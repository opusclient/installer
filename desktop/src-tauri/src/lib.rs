mod client_check;
mod platform_install;
mod r2_launcher;
mod window_chrome;

use client_check::{ClientCheckOutcome, check_latest_client_release, current_client_platform};
use platform_install::{
    InstallPaths, default_install_paths, ensure_no_running_opus_processes, extract_tar_gz_safe,
    extract_zip_safe, find_extracted_macos_app, inspect_installed_launcher, install_staged_bundle,
    launch_installed_app, validate_slim_macos_bundle,
};
use r2_launcher::{
    current_updater_target, download_and_verify_launcher, fetch_launcher_manifest,
    resolve_feed_configuration,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

const STATUS_EVENT: &str = "installer-status";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallerStatus {
    pub phase: String,
    pub step_index: u8,
    pub headline: String,
    pub detail: String,
    pub progress: Option<u8>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub installed_version: Option<String>,
    pub launcher_version: Option<String>,
    pub client_status: String,
    pub client_label: String,
    pub can_retry: bool,
    pub can_reinstall: bool,
    pub can_launch: bool,
}

impl Default for InstallerStatus {
    fn default() -> Self {
        Self {
            phase: "starting".into(),
            step_index: 0,
            headline: "Preparing Opus Installer".into(),
            detail: "Checking installed launcher and release services…".into(),
            progress: None,
            downloaded_bytes: 0,
            total_bytes: None,
            installed_version: None,
            launcher_version: None,
            client_status: "checking".into(),
            client_label: "Checking Client release…".into(),
            can_retry: false,
            can_reinstall: false,
            can_launch: false,
        }
    }
}

struct InnerState {
    status: InstallerStatus,
    running: bool,
}

pub struct InstallerCoordinator {
    inner: Mutex<InnerState>,
}

impl Default for InstallerCoordinator {
    fn default() -> Self {
        Self {
            inner: Mutex::new(InnerState {
                status: InstallerStatus::default(),
                running: false,
            }),
        }
    }
}

struct RunGuard(Arc<InstallerCoordinator>);

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .running = false;
    }
}

impl InstallerCoordinator {
    pub fn status(&self) -> InstallerStatus {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .status
            .clone()
    }

    fn begin(&self) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.running {
            return false;
        }
        guard.running = true;
        guard.status.can_retry = false;
        guard.status.can_reinstall = false;
        guard.status.can_launch = false;
        true
    }

    fn update(&self, app: &AppHandle, apply: impl FnOnce(&mut InstallerStatus)) -> InstallerStatus {
        let snapshot = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            apply(&mut guard.status);
            guard.status.clone()
        };
        let _ = app.emit(STATUS_EVENT, &snapshot);
        snapshot
    }

    pub async fn run(self: Arc<Self>, app: AppHandle, force_reinstall: bool) -> InstallerStatus {
        if !self.begin() {
            return self.status();
        }
        let _guard = RunGuard(Arc::clone(&self));

        let paths = match default_install_paths() {
            Ok(p) => p,
            Err(err) => {
                return self.fail(&app, 0, "Unsupported installation path", &err);
            }
        };

        let installed = inspect_installed_launcher(&paths);
        self.update(&app, |s| {
            s.phase = "checking".into();
            s.step_index = 0;
            s.headline = "Checking Client & Launcher".into();
            s.detail = "Verifying Opus Client release manifest and Launcher R2 feed…".into();
            s.progress = None;
            s.downloaded_bytes = 0;
            s.total_bytes = None;
            s.installed_version = installed.version.clone();
            s.client_status = "checking".into();
            s.client_label = "Checking Client release…".into();
        });

        if let Err(err) = self.check_client_stage(&app).await {
            return self.fail(&app, 0, "Client verification failed", &err);
        }

        let feed_cfg = match resolve_feed_configuration() {
            Ok(cfg) => cfg,
            Err(reason) => {
                return self.update(&app, |s| {
                    s.phase = "unconfigured".into();
                    s.step_index = 0;
                    s.headline = "R2 Launcher feed not configured".into();
                    s.detail = format!(
                        "{reason}. Provision OPUS_LAUNCHER_FEED_URL and OPUS_LAUNCHER_UPDATER_PUBLIC_KEY before distributing."
                    );
                    s.progress = None;
                    s.can_retry = true;
                    s.can_launch = installed.installed;
                });
            }
        };

        let target = match current_updater_target() {
            Ok(t) => t,
            Err(err) => return self.fail(&app, 0, "Unsupported platform", err),
        };

        let (manifest, artifact, download_url) =
            match fetch_launcher_manifest(&feed_cfg, target, cfg!(debug_assertions)).await {
                Ok(res) => res,
                Err(err) => return self.fail(&app, 0, "Could not fetch Launcher R2 feed", &err),
            };

        let remote_version = manifest.version.clone();
        self.update(&app, |s| {
            s.launcher_version = Some(remote_version.clone());
        });

        if let Some(current_version) = installed.version.as_deref() {
            if installed.installed && r2_launcher::is_version_downgrade(current_version, &remote_version) {
                return self.fail(
                    &app,
                    0,
                    "Refusing Launcher downgrade",
                    &format!(
                        "Feed offered Launcher v{remote_version}, which is older than installed v{current_version}."
                    ),
                );
            }
        }

        if !force_reinstall
            && installed.installed
            && installed.version.as_deref() == Some(remote_version.as_str())
        {
            return self.update(&app, |s| {
                s.phase = "up_to_date".into();
                s.step_index = 2;
                s.headline = format!("Opus Client v{remote_version} ready");
                s.detail = "Latest signed Launcher is already installed on this machine.".into();
                s.progress = Some(100);
                s.can_reinstall = true;
                s.can_launch = true;
            });
        }

        self.update(&app, |s| {
            s.phase = "downloading".into();
            s.step_index = 1;
            s.headline = format!("Downloading Launcher v{remote_version}");
            s.detail = "Streaming signed package from Cloudflare R2…".into();
            s.progress = Some(0);
            s.downloaded_bytes = 0;
            s.total_bytes = None;
        });

        let app_dl = app.clone();
        let coord_dl = Arc::clone(&self);
        let package = match download_and_verify_launcher(
            &feed_cfg,
            &manifest,
            &artifact,
            &download_url,
            |downloaded, total| {
                let pct = calculate_progress(downloaded, total);
                let detail = format_transfer(downloaded, total);
                coord_dl.update(&app_dl, |s| {
                    s.phase = "downloading".into();
                    s.step_index = 1;
                    s.progress = pct;
                    s.downloaded_bytes = downloaded;
                    s.total_bytes = total;
                    s.detail = detail;
                });
            },
        )
        .await
        {
            Ok(pkg) => pkg,
            Err(err) => return self.fail(&app, 1, "Download or signature check failed", &err),
        };

        self.update(&app, |s| {
            s.phase = "installing".into();
            s.step_index = 2;
            s.headline = format!("Installing Opus Client v{}", package.version);
            s.detail = "Verifying Slim bundle integrity and moving into Applications…".into();
            s.progress = None;
        });

        let sha_prefix: String = package.sha256.chars().take(12).collect();
        let is_zip = download_url.path().ends_with(".zip");
        let version_copy = package.version.clone();
        let paths_copy = paths.clone();
        let install_res = tauri::async_runtime::spawn_blocking(move || {
            perform_atomic_install(&package.bytes, is_zip, &paths_copy, &version_copy)
        })
        .await;

        match install_res {
            Ok(Ok(())) => {
                let status = self.update(&app, |s| {
                    s.phase = "installed".into();
                    s.step_index = 2;
                    s.headline = format!("Installed Opus Client v{remote_version}");
                    s.detail = format!(
                        "Ed25519 + SHA-256 ({sha_prefix}…) verified. Opening Opus Client…"
                    );
                    s.progress = Some(100);
                    s.installed_version = Some(remote_version);
                    s.can_reinstall = true;
                    s.can_launch = true;
                });
                let _ = tauri::async_runtime::spawn_blocking(|| {
                    std::thread::sleep(std::time::Duration::from_millis(550));
                })
                .await;
                if launch_installed_app(&paths).is_ok() {
                    app.exit(0);
                }
                status
            }
            Ok(Err(err)) => self.fail(&app, 2, "Installation failed", &err),
            Err(_) => self.fail(
                &app,
                2,
                "Installation failed",
                "Background installer task terminated unexpectedly.",
            ),
        }
    }

    async fn check_client_stage(&self, app: &AppHandle) -> Result<(), String> {
        let Some(pubkey) = client_check::resolve_client_public_key() else {
            if !cfg!(debug_assertions) {
                return Err("Client release signing public key is missing in this build.".to_owned());
            }
            self.update(app, |s| {
                s.client_status = "unconfigured".into();
                s.client_label = "Client key unconfigured in build".into();
            });
            return Ok(());
        };
        let origin = client_check::resolve_backend_origin()?;
        let platform = current_client_platform().map_err(str::to_owned)?;
        match check_latest_client_release(&origin, &pubkey, platform).await? {
            ClientCheckOutcome::Verified {
                channel,
                version,
                minecraft_version,
            } => {
                self.update(app, |s| {
                    s.client_status = "verified".into();
                    s.client_label = format!("Client {minecraft_version} · {channel} v{version}");
                });
            }
            ClientCheckOutcome::Pending(msg) => {
                self.update(app, |s| {
                    s.client_status = "pending".into();
                    s.client_label = msg;
                });
            }
            ClientCheckOutcome::Unavailable(msg) => {
                self.update(app, |s| {
                    s.client_status = "unavailable".into();
                    s.client_label = msg;
                });
            }
        }
        Ok(())
    }

    fn fail(&self, app: &AppHandle, step: u8, headline: &str, detail: &str) -> InstallerStatus {
        self.update(app, |s| {
            s.phase = "error".into();
            s.step_index = step;
            s.headline = headline.into();
            s.detail = detail.into();
            s.progress = None;
            s.can_retry = true;
        })
    }
}

fn perform_atomic_install(
    bytes: &[u8],
    is_zip: bool,
    paths: &InstallPaths,
    version: &str,
) -> Result<(), String> {
    ensure_no_running_opus_processes()?;
    let staging_dir = tempfile::Builder::new()
        .prefix("opus-installer-stage.")
        .tempdir()
        .map_err(|_| "Cannot allocate temporary staging folder.".to_owned())?;

    if is_zip {
        extract_zip_safe(bytes, staging_dir.path())?;
    } else {
        extract_tar_gz_safe(bytes, staging_dir.path())?;
    }

    #[cfg(target_os = "macos")]
    {
        let app_bundle = find_extracted_macos_app(staging_dir.path())?;
        validate_slim_macos_bundle(&app_bundle, true)?;
        install_staged_bundle(&app_bundle, paths, Some(version))
    }
    #[cfg(not(target_os = "macos"))]
    {
        install_staged_bundle(staging_dir.path(), paths, Some(version))
    }
}

pub fn calculate_progress(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|v| *v > 0)?;
    Some(((downloaded.saturating_mul(100)) / total).min(100) as u8)
}

fn format_transfer(downloaded: u64, total: Option<u64>) -> String {
    let mb = |b: u64| format!("{:.1} MB", b as f64 / (1024.0 * 1024.0));
    match total {
        Some(t) if t > 0 => format!("Downloading from R2 · {} / {}", mb(downloaded), mb(t)),
        _ => format!("Downloading from R2 · {}", mb(downloaded)),
    }
}

struct AppState {
    coordinator: Arc<InstallerCoordinator>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            coordinator: Arc::new(InstallerCoordinator::default()),
        }
    }
}

#[tauri::command]
fn installer_status(state: tauri::State<'_, AppState>) -> InstallerStatus {
    state.coordinator.status()
}

#[tauri::command]
async fn start_install(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    force_reinstall: Option<bool>,
) -> Result<InstallerStatus, String> {
    Ok(Arc::clone(&state.coordinator)
        .run(app, force_reinstall.unwrap_or(false))
        .await)
}

#[tauri::command]
fn launch_installed_launcher(app: AppHandle) -> Result<(), String> {
    let paths = default_install_paths()?;
    launch_installed_app(&paths)?;
    app.exit(0);
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            installer_status,
            start_install,
            launch_installed_launcher,
        ])
        .setup(|app| {
            let main_window = app
                .get_webview_window("main")
                .expect("main installer window must exist");
            window_chrome::configure_chrome(&main_window)?;
            let _ = main_window.show();
            let _ = main_window.set_focus();

            let handle = app.handle().clone();
            let coordinator = Arc::clone(&app.state::<AppState>().coordinator);
            tauri::async_runtime::spawn(async move {
                coordinator.run(handle, false).await;
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Opus Installer");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_calculation_handles_zero_and_overshoot() {
        assert_eq!(calculate_progress(0, None), None);
        assert_eq!(calculate_progress(10, Some(0)), None);
        assert_eq!(calculate_progress(50, Some(100)), Some(50));
        assert_eq!(calculate_progress(150, Some(100)), Some(100));
    }

    #[test]
    fn single_flight_coordinator_prevents_concurrent_runs() {
        let coord = InstallerCoordinator::default();
        assert!(coord.begin());
        assert!(!coord.begin());
    }

    #[test]
    #[ignore = "hits live https://dl.opusclient.com and https://api.opusclient.com"]
    fn live_r2_feed_and_backend_client_check_verify_and_stage_isolated() {
        let feed_url = std::env::var("OPUS_LAUNCHER_FEED_URL")
            .expect("OPUS_LAUNCHER_FEED_URL required for live test");
        let updater_key = std::env::var("OPUS_LAUNCHER_UPDATER_PUBLIC_KEY")
            .expect("OPUS_LAUNCHER_UPDATER_PUBLIC_KEY required for live test");
        let client_key_b64 = std::env::var("OPUS_RELEASE_SIGNING_PUBLIC_KEY")
            .expect("OPUS_RELEASE_SIGNING_PUBLIC_KEY required for live test");
        let backend_url = std::env::var("OPUS_BACKEND_URL")
            .unwrap_or_else(|_| "https://api.opusclient.com".to_owned());

        let feed_cfg =
            r2_launcher::parse_configuration(Some(&updater_key), Some(&feed_url), false).unwrap();
        let target = current_updater_target().unwrap();
        let client_origin = client_check::parse_backend_origin(&backend_url, false).unwrap();
        let client_key = client_check::decode_ed25519_public_key(&client_key_b64).unwrap();
        let client_platform = current_client_platform().unwrap();

        let (client_outcome, pkg, is_zip) = tauri::async_runtime::block_on(async {
            let client_outcome =
                check_latest_client_release(&client_origin, &client_key, client_platform)
                    .await
                    .unwrap();
            let (manifest, artifact, dl_url) = fetch_launcher_manifest(&feed_cfg, target, false)
                .await
                .unwrap();
            let is_zip = dl_url.path().ends_with(".zip");
            let pkg =
                download_and_verify_launcher(&feed_cfg, &manifest, &artifact, &dl_url, |_, _| {})
                    .await
                    .unwrap();
            (client_outcome, pkg, is_zip)
        });

        assert!(
            matches!(
                client_outcome,
                ClientCheckOutcome::Verified { .. } | ClientCheckOutcome::Pending(_)
            ),
            "Unexpected live client check outcome: {client_outcome:?}"
        );

        let isolated = tempfile::TempDir::new().unwrap();
        let paths = InstallPaths {
            destination: isolated.path().join("Applications/Opus Client.app"),
            legacy_destination: Some(isolated.path().join("Applications/Opus Launcher.app")),
            backup_root: isolated.path().join("Trash"),
        };
        perform_atomic_install(&pkg.bytes, is_zip, &paths, &pkg.version).unwrap();
        let installed = inspect_installed_launcher(&paths);
        assert!(installed.installed);
        assert_eq!(installed.version.as_deref(), Some(pkg.version.as_str()));
    }
}
