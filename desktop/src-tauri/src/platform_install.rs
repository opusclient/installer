use flate2::read::GzDecoder;
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::path::{Component, Path, PathBuf};
use tar::Archive;
use zip::ZipArchive;

const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_EXTRACTED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct InstallPaths {
    pub destination: PathBuf,
    pub legacy_destination: Option<PathBuf>,
    pub backup_root: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledInfo {
    pub installed: bool,
    pub version: Option<String>,
    pub path: PathBuf,
}

pub fn default_install_paths() -> Result<InstallPaths, String> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Unable to locate user home directory.".to_owned())?;
        Ok(InstallPaths {
            destination: PathBuf::from("/Applications/Opus Client.app"),
            legacy_destination: Some(PathBuf::from("/Applications/Opus Launcher.app")),
            backup_root: home.join(".Trash"),
        })
    }
    #[cfg(target_os = "windows")]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(|| "Unable to locate LOCALAPPDATA directory.".to_owned())?;
        Ok(InstallPaths {
            destination: local.join("Programs").join("Opus Client"),
            legacy_destination: None,
            backup_root: local.join("OpusClientBackup"),
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Unable to locate user home directory.".to_owned())?;
        Ok(InstallPaths {
            destination: home.join(".local/share/opus-client"),
            legacy_destination: None,
            backup_root: home.join(".local/share/opus-client-backup"),
        })
    }
}

pub fn inspect_installed_launcher(paths: &InstallPaths) -> InstalledInfo {
    #[cfg(target_os = "macos")]
    {
        let plist = paths.destination.join("Contents/Info.plist");
        let exe = paths.destination.join("Contents/MacOS/opus-launcher");
        if exe.is_file() && plist.is_file() {
            let version = read_macos_bundle_version(&plist);
            return InstalledInfo {
                installed: true,
                version,
                path: paths.destination.clone(),
            };
        }
        InstalledInfo {
            installed: false,
            version: None,
            path: paths.destination.clone(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let version_file = paths.destination.join(".opus-launcher-version");
        let installed = paths.destination.exists();
        let version = if installed {
            fs::read_to_string(version_file)
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        InstalledInfo {
            installed,
            version,
            path: paths.destination.clone(),
        }
    }
}

#[cfg(target_os = "macos")]
fn read_macos_bundle_version(plist_path: &Path) -> Option<String> {
    let output = std::process::Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleShortVersionString"])
        .arg(plist_path)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let val = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if val.is_empty() { None } else { Some(val) }
}

pub fn is_safe_relative_path(path: &Path) -> Result<PathBuf, &'static str> {
    if path.as_os_str().is_empty() || path.is_absolute() {
        return Err("Archive contains empty or absolute path");
    }
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Archive contains forbidden path traversal");
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("Archive contains empty relative path");
    }
    Ok(clean)
}

fn is_apple_double_entry(rel: &Path) -> bool {
    rel.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("._"))
}

pub fn extract_tar_gz_safe(bytes: &[u8], dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest)
        .map_err(|_| "Cannot create extraction staging directory.".to_owned())?;
    let decoder = GzDecoder::new(Cursor::new(bytes));
    let mut archive = Archive::new(decoder);
    let entries = archive
        .entries()
        .map_err(|_| "Corrupt Launcher .tar.gz archive.".to_owned())?;

    let mut count = 0usize;
    let mut total_bytes = 0u64;

    for entry_res in entries {
        count += 1;
        if count > MAX_ARCHIVE_ENTRIES {
            return Err("Launcher archive exceeds maximum entry count.".to_owned());
        }
        let mut entry = entry_res.map_err(|_| "Invalid entry in Launcher archive.".to_owned())?;
        let raw_path = entry
            .path()
            .map_err(|_| "Invalid path in Launcher archive.".to_owned())?;
        let rel = is_safe_relative_path(&raw_path).map_err(|e| e.to_owned())?;
        let target = dest.join(&rel);
        let kind = entry.header().entry_type();

        if kind.is_dir() {
            fs::create_dir_all(&target)
                .map_err(|_| "Failed creating directory from archive.".to_owned())?;
            continue;
        }

        if kind.is_symlink() {
            let link_target = entry
                .link_name()
                .map_err(|_| "Invalid symlink in Launcher archive.".to_owned())?
                .ok_or_else(|| "Symlink missing target in Launcher archive.".to_owned())?;
            if link_target.is_absolute() {
                return Err("Absolute symlinks are forbidden in Launcher archive.".to_owned());
            }
            let parent = rel.parent().unwrap_or_else(|| Path::new(""));
            let resolved = normalize_lexical(&parent.join(&link_target))
                .ok_or_else(|| "Symlink escapes Launcher archive root.".to_owned())?;
            let _ = resolved;
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)
                    .map_err(|_| "Failed creating symlink parent directory.".to_owned())?;
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&link_target, &target)
                    .map_err(|_| "Failed restoring bundle symlink.".to_owned())?;
            }
            #[cfg(not(unix))]
            {
                let _ = link_target;
                return Err("Symlinks are unsupported on this platform.".to_owned());
            }
            continue;
        }

        if !kind.is_file() {
            return Err("Unsupported special file type in Launcher archive.".to_owned());
        }
        // macOS BSD tar created without COPYFILE_DISABLE=1 emits AppleDouble `._*` sidecar entries
        // that corrupt signed .app bundles if unpacked as literal files inside Contents/.
        if is_apple_double_entry(&rel) {
            continue;
        }

        let declared_size = entry.size();
        if declared_size > MAX_SINGLE_FILE_BYTES {
            return Err("Archive entry exceeds single-file size limit.".to_owned());
        }
        total_bytes = total_bytes
            .checked_add(declared_size)
            .filter(|t| *t <= MAX_EXTRACTED_BYTES)
            .ok_or_else(|| "Extracted archive exceeds maximum total size.".to_owned())?;

        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|_| "Failed creating parent directory for archive file.".to_owned())?;
        }
        let entry_mode = entry.header().mode().ok();
        let mut out = File::create(&target)
            .map_err(|_| "Failed creating file during extraction.".to_owned())?;
        let copied = io::copy(&mut (&mut entry).take(MAX_SINGLE_FILE_BYTES + 1), &mut out)
            .map_err(|_| "Failed writing extracted file.".to_owned())?;
        if copied > MAX_SINGLE_FILE_BYTES {
            return Err("Archive entry exceeded declared stream bound.".to_owned());
        }
        #[cfg(unix)]
        if let Some(mode) = entry_mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode & 0o777));
        }
    }

    Ok(())
}

pub fn extract_zip_safe(bytes: &[u8], dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest)
        .map_err(|_| "Cannot create extraction staging directory.".to_owned())?;
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "Corrupt Launcher .zip archive.".to_owned())?;
    if archive.is_empty() || archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("Launcher zip archive entry count out of bounds.".to_owned());
    }
    let mut total_bytes = 0u64;
    for idx in 0..archive.len() {
        let entry = archive
            .by_index(idx)
            .map_err(|_| "Invalid entry in Launcher zip archive.".to_owned())?;
        let Some(name) = entry.enclosed_name() else {
            return Err("Launcher zip contains unsafe path.".to_owned());
        };
        if let Some(mode) = entry.unix_mode()
            && (mode & 0o170000) == 0o120000
        {
            return Err("Symlinks are forbidden inside Launcher zip archives.".to_owned());
        }
        let target = dest.join(name);
        if entry.is_dir() {
            fs::create_dir_all(&target)
                .map_err(|_| "Failed creating directory from zip archive.".to_owned())?;
            continue;
        }
        let declared_size = entry.size();
        if declared_size > MAX_SINGLE_FILE_BYTES {
            return Err("Zip entry exceeds single-file size limit.".to_owned());
        }
        let remaining_total = MAX_EXTRACTED_BYTES
            .checked_sub(total_bytes)
            .ok_or_else(|| "Extracted zip exceeds maximum total size.".to_owned())?;
        let entry_limit = remaining_total.min(MAX_SINGLE_FILE_BYTES);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|_| "Failed creating zip parent directory.".to_owned())?;
        }
        let mut out = File::create(&target)
            .map_err(|_| "Failed creating file from zip archive.".to_owned())?;
        let copied = io::copy(&mut entry.take(entry_limit.saturating_add(1)), &mut out)
            .map_err(|_| "Failed writing extracted zip file.".to_owned())?;
        if copied > MAX_SINGLE_FILE_BYTES || copied > remaining_total {
            let _ = fs::remove_file(&target);
            return Err("Extracted zip exceeded maximum size limit.".to_owned());
        }
        if copied != declared_size {
            let _ = fs::remove_file(&target);
            return Err("Zip entry uncompressed size does not match archive metadata.".to_owned());
        }
        total_bytes = total_bytes
            .checked_add(copied)
            .filter(|t| *t <= MAX_EXTRACTED_BYTES)
            .ok_or_else(|| "Extracted zip exceeds maximum total size.".to_owned())?;
    }
    Ok(())
}

fn normalize_lexical(path: &Path) -> Option<PathBuf> {
    let mut stack = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(p) => stack.push(p),
            Component::ParentDir => {
                stack.pop()?;
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(stack.into_iter().collect())
}

pub fn find_extracted_macos_app(root: &Path) -> Result<PathBuf, String> {
    let direct = root.join("Opus Client.app");
    if direct.is_dir() {
        return Ok(direct);
    }
    for entry in fs::read_dir(root)
        .map_err(|_| "Cannot inspect extracted staging folder.".to_owned())?
        .flatten()
    {
        let p = entry.path();
        if p.is_dir() && p.file_name().is_some_and(|n| n == "Opus Client.app") {
            return Ok(p);
        }
        if p.is_dir() {
            let nested = p.join("Opus Client.app");
            if nested.is_dir() {
                return Ok(nested);
            }
        }
    }
    Err("Downloaded archive does not contain Opus Client.app.".to_owned())
}

pub fn validate_slim_macos_bundle(app_dir: &Path, verify_codesign: bool) -> Result<(), String> {
    let exe = app_dir.join("Contents/MacOS/opus-launcher");
    let info = app_dir.join("Contents/Info.plist");
    let game_stub = app_dir.join("Contents/Resources/Minecraft.app/Contents/MacOS/Minecraft");
    let media = app_dir.join("Contents/Resources/launcher-media/opus-night-sky-v1.mp4");

    if !exe.is_file() || !info.is_file() || !game_stub.is_file() || !media.is_file() {
        return Err("Extracted Opus Client.app is incomplete.".to_owned());
    }
    for forbidden in ["bootstrap", "opus-optim", "mc189-beta"] {
        if app_dir.join("Contents/Resources").join(forbidden).exists() {
            return Err(format!(
                "Downloaded Launcher unexpectedly contains Client artifact '{forbidden}'."
            ));
        }
    }
    if verify_codesign {
        #[cfg(target_os = "macos")]
        {
            let status = std::process::Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(app_dir)
                .status()
                .map_err(|_| "Unable to run macOS codesign verification.".to_owned())?;
            if !status.success() {
                return Err(
                    "Extracted Opus Client.app failed macOS codesign verification.".to_owned(),
                );
            }
        }
    }
    Ok(())
}

pub fn ensure_no_running_opus_processes() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/bin/ps")
            .args(["-A", "-o", "command="])
            .output()
            .map_err(|_| "Unable to inspect running Opus processes.".to_owned())?;
        if !output.status.success() {
            return Err("Unable to inspect running Opus processes.".to_owned());
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let active = text.lines().any(|line| {
            line.contains("/Applications/Opus Client.app/Contents/MacOS/opus-launcher")
                || line.contains("/Applications/Opus Launcher.app/Contents/MacOS/opus-launcher")
                || line.contains("Minecraft.app/Contents/MacOS/Minecraft")
                || line.contains("org.polydevs.opusmc.bootstrap.OpusBootstrapMain")
        });
        if active {
            return Err(
                "Close Opus Client and Minecraft before installing, then retry.".to_owned(),
            );
        }
    }
    Ok(())
}

pub fn install_staged_bundle(
    staged_source: &Path,
    paths: &InstallPaths,
    version_tag: Option<&str>,
) -> Result<(), String> {
    if !staged_source.exists() {
        return Err("Staged Launcher bundle does not exist.".to_owned());
    }
    fs::create_dir_all(&paths.backup_root)
        .map_err(|_| "Cannot create backup folder for previous installation.".to_owned())?;
    let dest_parent = paths
        .destination
        .parent()
        .ok_or_else(|| "Invalid installation destination path.".to_owned())?;
    fs::create_dir_all(dest_parent)
        .map_err(|_| "Cannot create installation parent folder.".to_owned())?;

    let backup_dir = tempfile::Builder::new()
        .prefix("Opus Client backup.")
        .tempdir_in(&paths.backup_root)
        .map_err(|_| "Cannot allocate installation backup directory.".to_owned())?
        .keep();

    let mut moved_backups: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut existing_candidates = vec![paths.destination.clone()];
    if let Some(legacy) = &paths.legacy_destination {
        existing_candidates.push(legacy.clone());
    }

    for candidate in existing_candidates {
        if !candidate.exists() {
            continue;
        }
        let name = candidate
            .file_name()
            .ok_or_else(|| "Invalid existing bundle name.".to_owned())?;
        let backup_target = backup_dir.join(name);
        if fs::rename(&candidate, &backup_target).is_err() {
            rollback_backups(&moved_backups);
            let _ = fs::remove_dir_all(&backup_dir);
            return Err("Unable to move existing Opus installation to backup. Close running apps or check folder permissions.".to_owned());
        }
        moved_backups.push((candidate, backup_target));
    }

    let install_result = match fs::rename(staged_source, &paths.destination) {
        Ok(()) => Ok(()),
        Err(_) => copy_dir_recursive(staged_source, &paths.destination),
    };

    if let Err(err) = install_result {
        let _ = fs::remove_dir_all(&paths.destination);
        rollback_backups(&moved_backups);
        let _ = fs::remove_dir_all(&backup_dir);
        return Err(err);
    }

    #[cfg(not(target_os = "macos"))]
    if let Some(version) = version_tag {
        let _ = fs::write(paths.destination.join(".opus-launcher-version"), version);
    }
    #[cfg(target_os = "macos")]
    let _ = version_tag;

    if moved_backups.is_empty() {
        let _ = fs::remove_dir(&backup_dir);
    }
    Ok(())
}

fn rollback_backups(moved: &[(PathBuf, PathBuf)]) {
    for (original, backup) in moved.iter().rev() {
        if backup.exists() && !original.exists() {
            let _ = fs::rename(backup, original);
        }
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/ditto")
            .arg(src)
            .arg(dst)
            .status()
            .map_err(|_| "Unable to copy Launcher bundle into destination.".to_owned())?;
        if !status.success() {
            return Err("Failed copying Opus Client.app to Applications.".to_owned());
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::create_dir_all(dst).map_err(|_| "Failed creating destination directory.".to_owned())?;
        for entry in fs::read_dir(src).map_err(|_| "Failed reading staged directory.".to_owned())? {
            let entry = entry.map_err(|_| "Failed inspecting staged entry.".to_owned())?;
            let target = dst.join(entry.file_name());
            if entry.path().is_dir() {
                copy_dir_recursive(&entry.path(), &target)?;
            } else {
                fs::copy(entry.path(), &target)
                    .map_err(|_| "Failed copying staged file to destination.".to_owned())?;
            }
        }
        Ok(())
    }
}

pub fn launch_installed_app(paths: &InstallPaths) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if !paths.destination.is_dir() {
            return Err("Opus Client.app is not installed yet.".to_owned());
        }
        let status = std::process::Command::new("/usr/bin/open")
            .arg("-a")
            .arg(&paths.destination)
            .status()
            .map_err(|_| "Unable to open Opus Client.app.".to_owned())?;
        if !status.success() {
            return Err("macOS could not open Opus Client.app.".to_owned());
        }
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        let exe = paths.destination.join("opus-launcher.exe");
        if !exe.is_file() {
            return Err("Opus Client executable is not installed yet.".to_owned());
        }
        std::process::Command::new(exe)
            .spawn()
            .map_err(|_| "Unable to launch Opus Client.".to_owned())?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let exe = paths.destination.join("opus-launcher");
        if !exe.is_file() {
            return Err("Opus Client executable is not installed yet.".to_owned());
        }
        std::process::Command::new(exe)
            .spawn()
            .map_err(|_| "Unable to launch Opus Client.".to_owned())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use tar::Builder;
    use tempfile::TempDir;

    fn make_tar_gz_bundle(include_forbidden: bool) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let enc = GzEncoder::new(&mut buf, Compression::default());
            let mut tar = Builder::new(enc);

            let add_file = |tar: &mut Builder<GzEncoder<&mut Vec<u8>>>, rel: &str, body: &[u8]| {
                let mut hdr = tar::Header::new_gnu();
                hdr.set_size(body.len() as u64);
                hdr.set_mode(0o755);
                hdr.set_cksum();
                tar.append_data(&mut hdr, rel, body).unwrap();
            };

            add_file(&mut tar, "._Opus Client.app", b"appledouble-root");
            add_file(&mut tar, "Opus Client.app/Contents/._Info.plist", b"appledouble-plist");
            add_file(
                &mut tar,
                "Opus Client.app/Contents/MacOS/opus-launcher",
                b"#!/bin/sh\n",
            );
            add_file(&mut tar, "Opus Client.app/Contents/Info.plist", b"<plist/>");
            add_file(
                &mut tar,
                "Opus Client.app/Contents/Resources/Minecraft.app/Contents/MacOS/Minecraft",
                b"stub",
            );
            add_file(
                &mut tar,
                "Opus Client.app/Contents/Resources/launcher-media/opus-night-sky-v1.mp4",
                b"mp4",
            );
            if include_forbidden {
                add_file(
                    &mut tar,
                    "Opus Client.app/Contents/Resources/bootstrap/client.jar",
                    b"bad",
                );
            }
            tar.finish().unwrap();
        }
        buf
    }

    #[test]
    fn rejects_path_traversal_and_extracts_valid_slim_bundle() {
        assert!(is_safe_relative_path(Path::new("../escape")).is_err());
        assert!(is_safe_relative_path(Path::new("/abs/path")).is_err());
        assert!(is_safe_relative_path(Path::new("Opus Client.app/Contents/Info.plist")).is_ok());

        let tmp = TempDir::new().unwrap();
        let bytes = make_tar_gz_bundle(false);
        extract_tar_gz_safe(&bytes, tmp.path()).unwrap();
        assert!(!tmp.path().join("._Opus Client.app").exists());
        assert!(!tmp.path().join("Opus Client.app/Contents/._Info.plist").exists());
        let app = find_extracted_macos_app(tmp.path()).unwrap();
        validate_slim_macos_bundle(&app, false).unwrap();

        let bad_tmp = TempDir::new().unwrap();
        extract_tar_gz_safe(&make_tar_gz_bundle(true), bad_tmp.path()).unwrap();
        let bad_app = find_extracted_macos_app(bad_tmp.path()).unwrap();
        assert!(validate_slim_macos_bundle(&bad_app, false).is_err());
    }

    #[test]
    fn transactional_install_backs_up_existing_and_legacy_apps_in_isolated_temp() {
        let root = TempDir::new().unwrap();
        let dest = root.path().join("Applications/Opus Client.app");
        let legacy = root.path().join("Applications/Opus Launcher.app");
        let backup = root.path().join("Trash");
        fs::create_dir_all(dest.join("Contents")).unwrap();
        fs::write(dest.join("Contents/marker"), b"old-client").unwrap();
        fs::create_dir_all(legacy.join("Contents")).unwrap();
        fs::write(legacy.join("Contents/legacy"), b"old-launcher").unwrap();

        let staged = root.path().join("stage/Opus Client.app");
        fs::create_dir_all(staged.join("Contents")).unwrap();
        fs::write(staged.join("Contents/marker"), b"new-slim").unwrap();

        let paths = InstallPaths {
            destination: dest.clone(),
            legacy_destination: Some(legacy.clone()),
            backup_root: backup.clone(),
        };

        install_staged_bundle(&staged, &paths, Some("0.1.0")).unwrap();
        assert_eq!(fs::read(dest.join("Contents/marker")).unwrap(), b"new-slim");
        assert!(!legacy.exists());

        let backups: Vec<_> = fs::read_dir(&backup).unwrap().flatten().collect();
        assert_eq!(backups.len(), 1);
        let bdir = backups[0].path();
        assert_eq!(
            fs::read(bdir.join("Opus Client.app/Contents/marker")).unwrap(),
            b"old-client"
        );
        assert_eq!(
            fs::read(bdir.join("Opus Launcher.app/Contents/legacy")).unwrap(),
            b"old-launcher"
        );
    }
}
