use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use url::Url;

const PINNED_FEED_URL: Option<&str> = option_env!("OPUS_LAUNCHER_FEED_URL");
const PINNED_UPDATER_KEY: Option<&str> = option_env!("OPUS_LAUNCHER_UPDATER_PUBLIC_KEY");
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_PACKAGE_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LauncherFeedManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    pub platforms: HashMap<String, LauncherPlatformArtifact>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LauncherPlatformArtifact {
    pub url: String,
    pub signature: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LauncherFeedConfig {
    pub feed_url: Url,
    pub public_key: PublicKey,
}

#[derive(Debug, Clone)]
pub struct VerifiedLauncherPackage {
    pub version: String,
    pub bytes: Vec<u8>,
    pub sha256: String,
}

pub fn current_updater_target() -> Result<&'static str, &'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("darwin-aarch64"),
        ("macos", "x86_64") => Ok("darwin-x86_64"),
        ("windows", "x86_64") => Ok("windows-x86_64"),
        ("windows", "aarch64") => Ok("windows-aarch64"),
        ("linux", "x86_64") => Ok("linux-x86_64"),
        ("linux", "aarch64") => Ok("linux-aarch64"),
        _ => Err("Unsupported operating system or architecture"),
    }
}

pub fn resolve_feed_configuration() -> Result<LauncherFeedConfig, String> {
    let runtime_url = if cfg!(debug_assertions) {
        std::env::var("OPUS_LAUNCHER_FEED_URL").ok()
    } else {
        None
    };
    let runtime_key = if cfg!(debug_assertions) {
        std::env::var("OPUS_LAUNCHER_UPDATER_PUBLIC_KEY").ok()
    } else {
        None
    };
    let feed = runtime_url.or_else(|| PINNED_FEED_URL.map(ToOwned::to_owned));
    let key = runtime_key.or_else(|| PINNED_UPDATER_KEY.map(ToOwned::to_owned));
    parse_configuration(key.as_deref(), feed.as_deref(), cfg!(debug_assertions))
}

pub fn parse_configuration(
    key: Option<&str>,
    feed_url: Option<&str>,
    allow_loopback_http: bool,
) -> Result<LauncherFeedConfig, String> {
    let key = key
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "Missing Launcher updater public key".to_owned())?;
    let feed_raw = feed_url
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "Missing Launcher R2 feed URL".to_owned())?;
    if key.len() > 16384 {
        return Err("Launcher public key is too large".to_owned());
    }
    let public_key = decode_minisign_public_key(key)?;
    let url = Url::parse(feed_raw).map_err(|_| "Invalid Launcher R2 feed URL".to_owned())?;
    validate_origin_url(&url, allow_loopback_http)?;
    if url.query().is_some() || !url.path().ends_with(".json") {
        return Err("Launcher R2 feed must be a static .json manifest URL".to_owned());
    }
    Ok(LauncherFeedConfig {
        feed_url: url,
        public_key,
    })
}

pub fn decode_minisign_public_key(raw: &str) -> Result<PublicKey, String> {
    let trimmed = raw.trim();
    if let Ok(decoded_bytes) = STANDARD.decode(trimmed)
        && let Ok(text) = String::from_utf8(decoded_bytes)
        && let Ok(pk) = PublicKey::decode(&text)
    {
        return Ok(pk);
    }
    PublicKey::decode(trimmed).map_err(|_| "Invalid minisign public key".to_owned())
}

fn decode_minisign_signature(raw: &str) -> Result<Signature, String> {
    let trimmed = raw.trim();
    if let Ok(decoded_bytes) = STANDARD.decode(trimmed)
        && let Ok(text) = String::from_utf8(decoded_bytes)
        && let Ok(sig) = Signature::decode(&text)
    {
        return Ok(sig);
    }
    Signature::decode(trimmed).map_err(|_| "Invalid minisign signature".to_owned())
}

pub fn validate_origin_url(url: &Url, allow_loopback_http: bool) -> Result<(), String> {
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("Credentials and URL fragments are forbidden".to_owned());
    }
    match url.scheme() {
        "https" if url.port_or_known_default() == Some(443) => match url.host() {
            Some(url::Host::Domain(host))
                if host.contains('.') && !host.ends_with(".localhost") =>
            {
                Ok(())
            }
            _ => Err("Public HTTPS hostname is required".to_owned()),
        },
        "http" if allow_loopback_http => match url.host_str() {
            Some("127.0.0.1" | "localhost" | "::1") => Ok(()),
            _ => Err("Insecure HTTP is only permitted on loopback in debug builds".to_owned()),
        },
        _ => Err("HTTPS on port 443 is required".to_owned()),
    }
}

pub fn validate_artifact_url(
    feed_url: &Url,
    artifact_raw: &str,
    allow_loopback_http: bool,
) -> Result<Url, String> {
    let artifact_url =
        Url::parse(artifact_raw.trim()).map_err(|_| "Invalid Launcher package URL".to_owned())?;
    validate_origin_url(&artifact_url, allow_loopback_http)?;
    if artifact_url.origin() != feed_url.origin() || artifact_url.query().is_some() {
        return Err("Launcher package must originate from the pinned R2 feed origin".to_owned());
    }
    let path = artifact_url.path();
    if !(path.ends_with(".app.tar.gz") || path.ends_with(".tar.gz") || path.ends_with(".zip")) {
        return Err("Unsupported Launcher archive format".to_owned());
    }
    Ok(artifact_url)
}

pub fn verify_launcher_bytes(
    public_key: &PublicKey,
    announced_version: &str,
    signature_raw: &str,
    expected_sha256: Option<&str>,
    bytes: &[u8],
) -> Result<String, String> {
    let signature = decode_minisign_signature(signature_raw)?;
    public_key
        .verify(bytes, &signature, false)
        .map_err(|_| "Launcher package signature verification failed".to_owned())?;

    verify_signed_version(signature.trusted_comment(), announced_version)?;

    let actual_sha = hex_sha256(bytes);
    if let Some(expected) = expected_sha256 {
        let normalized = expected.trim().to_ascii_lowercase();
        if normalized.len() != 64 || normalized != actual_sha {
            return Err("Launcher package SHA-256 mismatch".to_owned());
        }
    }
    Ok(actual_sha)
}

fn verify_signed_version(trusted_comment: &str, announced_version: &str) -> Result<(), String> {
    let announced = announced_version.trim().trim_start_matches('v');
    if announced.is_empty() {
        return Err("Announced Launcher version is empty".to_owned());
    }
    for token in trusted_comment.split('\t') {
        if let Some(signed_ver) = token.strip_prefix("version:") {
            if signed_ver.trim().trim_start_matches('v') == announced {
                return Ok(());
            }
            return Err("Signed version metadata does not match release manifest".to_owned());
        }
    }
    Err("Signature is missing trusted version metadata".to_owned())
}

pub fn is_version_downgrade(installed: &str, remote: &str) -> bool {
    match (parse_semver(installed), parse_semver(remote)) {
        (Some(cur), Some(cand)) => compare_semver(&cand, &cur) == std::cmp::Ordering::Less,
        _ => false,
    }
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, Option<String>)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let without_build = trimmed.split('+').next()?;
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.to_owned())),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, pre))
}

fn compare_semver(
    a: &(u64, u64, u64, Option<String>),
    b: &(u64, u64, u64, Option<String>),
) -> std::cmp::Ordering {
    match (a.0, a.1, a.2).cmp(&(b.0, b.1, b.2)) {
        std::cmp::Ordering::Equal => match (&a.3, &b.3) {
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (Some(_), None) => std::cmp::Ordering::Less,
            (Some(ap), Some(bp)) => {
                let mut ai = ap.split('.');
                let mut bi = bp.split('.');
                loop {
                    match (ai.next(), bi.next()) {
                        (None, None) => return std::cmp::Ordering::Equal,
                        (None, Some(_)) => return std::cmp::Ordering::Less,
                        (Some(_), None) => return std::cmp::Ordering::Greater,
                        (Some(x), Some(y)) if x == y => continue,
                        (Some(x), Some(y)) => match (x.parse::<u64>(), y.parse::<u64>()) {
                            (Ok(xn), Ok(yn)) => return xn.cmp(&yn),
                            (Ok(_), Err(_)) => return std::cmp::Ordering::Less,
                            (Err(_), Ok(_)) => return std::cmp::Ordering::Greater,
                            (Err(_), Err(_)) => return x.cmp(y),
                        },
                    }
                }
            }
        },
        other => other,
    }
}

pub fn hex_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub async fn fetch_launcher_manifest(
    config: &LauncherFeedConfig,
    target: &str,
    allow_loopback_http: bool,
) -> Result<(LauncherFeedManifest, LauncherPlatformArtifact, Url), String> {
    let client = build_http_client()?;
    let response = client
        .get(config.feed_url.clone())
        .send()
        .await
        .map_err(|_| "Failed to connect to Launcher R2 feed.".to_owned())?;
    if !response.status().is_success() {
        return Err(format!(
            "Launcher R2 feed returned HTTP {}.",
            response.status().as_u16()
        ));
    }
    let bytes = read_bounded(response, MAX_MANIFEST_BYTES, |_, _| {}).await?;
    let manifest: LauncherFeedManifest = serde_json::from_slice(&bytes)
        .map_err(|_| "Invalid Launcher R2 manifest JSON.".to_owned())?;
    if manifest.version.trim().is_empty() || manifest.version.len() > 64 {
        return Err("Invalid Launcher version in R2 manifest.".to_owned());
    }
    let artifact = manifest
        .platforms
        .get(target)
        .cloned()
        .ok_or_else(|| format!("No Launcher package available for platform '{target}'."))?;
    let download_url = validate_artifact_url(&config.feed_url, &artifact.url, allow_loopback_http)?;
    Ok((manifest, artifact, download_url))
}

pub async fn download_and_verify_launcher<F>(
    config: &LauncherFeedConfig,
    manifest: &LauncherFeedManifest,
    artifact: &LauncherPlatformArtifact,
    download_url: &Url,
    mut on_progress: F,
) -> Result<VerifiedLauncherPackage, String>
where
    F: FnMut(u64, Option<u64>),
{
    let client = build_http_client()?;
    let response = client
        .get(download_url.clone())
        .send()
        .await
        .map_err(|_| "Failed to download Launcher package from R2.".to_owned())?;
    if !response.status().is_success() {
        return Err(format!(
            "Launcher package download failed with HTTP {}.",
            response.status().as_u16()
        ));
    }
    let mut last_emit = Instant::now();
    let bytes = read_bounded(response, MAX_PACKAGE_BYTES, |downloaded, total| {
        if last_emit.elapsed() >= Duration::from_millis(80)
            || total.is_some_and(|t| downloaded == t)
        {
            on_progress(downloaded, total);
            last_emit = Instant::now();
        }
    })
    .await?;

    let sha256 = verify_launcher_bytes(
        &config.public_key,
        &manifest.version,
        &artifact.signature,
        artifact.sha256.as_deref(),
        &bytes,
    )?;

    Ok(VerifiedLauncherPackage {
        version: manifest.version.clone(),
        bytes,
        sha256,
    })
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .user_agent(concat!("Opus-Installer/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "HTTP client unavailable.".to_owned())
}

async fn read_bounded<F: FnMut(u64, Option<u64>)>(
    mut response: reqwest::Response,
    max: usize,
    mut progress: F,
) -> Result<Vec<u8>, String> {
    let total = response.content_length();
    if total.is_some_and(|size| size > max as u64) {
        return Err("Download exceeds maximum allowed size.".to_owned());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Download interrupted before completion.".to_owned())?
    {
        let next_len = bytes
            .len()
            .checked_add(chunk.len())
            .filter(|len| *len <= max)
            .ok_or_else(|| "Download exceeds maximum allowed size.".to_owned())?;
        if next_len > bytes.capacity() {
            let cap = bytes
                .capacity()
                .saturating_mul(2)
                .max(64 * 1024)
                .max(next_len)
                .min(max);
            bytes
                .try_reserve_exact(cap - bytes.len())
                .map_err(|_| "Insufficient memory for package download.".to_owned())?;
        }
        bytes.extend_from_slice(&chunk);
        progress(bytes.len() as u64, total);
    }
    if total.is_some_and(|size| size != bytes.len() as u64) {
        return Err("Download truncated before declared Content-Length.".to_owned());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    // Official Tauri/minisign public test vector (payload = b"test", version = "2.0.0").
    const TEST_PUBLIC: &str = "untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe";
    const TEST_SIGNATURE: &str = "untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==";

    #[test]
    fn verifies_minisign_signature_signed_version_and_sha256() {
        let pk = decode_minisign_public_key(&STANDARD.encode(TEST_PUBLIC)).unwrap();
        let sig_b64 = STANDARD.encode(TEST_SIGNATURE);
        let expected_sha = hex_sha256(b"test");

        assert!(
            verify_launcher_bytes(&pk, "2.0.0", &sig_b64, Some(&expected_sha), b"test").is_ok()
        );
        assert!(
            verify_launcher_bytes(&pk, "3.0.0", &sig_b64, Some(&expected_sha), b"test").is_err()
        );
        assert!(
            verify_launcher_bytes(&pk, "2.0.0", &sig_b64, Some(&expected_sha), b"tampered")
                .is_err()
        );
        assert!(
            verify_launcher_bytes(&pk, "2.0.0", &sig_b64, Some(&"0".repeat(64)), b"test").is_err()
        );
    }

    #[test]
    fn enforces_https_static_json_and_same_origin_packages() {
        let pk_b64 = STANDARD.encode(TEST_PUBLIC);
        assert!(
            parse_configuration(
                Some(&pk_b64),
                Some("https://updates.opusclient.com/launcher/latest.json"),
                false
            )
            .is_ok()
        );
        assert!(
            parse_configuration(
                Some(&pk_b64),
                Some("http://updates.opusclient.com/launcher/latest.json"),
                false
            )
            .is_err()
        );
        assert!(
            parse_configuration(
                Some(&pk_b64),
                Some("https://updates.opusclient.com/launcher/latest.json?v=1"),
                false
            )
            .is_err()
        );

        let feed = Url::parse("https://updates.opusclient.com/launcher/latest.json").unwrap();
        assert!(
            validate_artifact_url(
                &feed,
                "https://updates.opusclient.com/launcher/0.1.0/Opus.app.tar.gz",
                false
            )
            .is_ok()
        );
        assert!(
            validate_artifact_url(&feed, "https://evil.example.com/Opus.app.tar.gz", false)
                .is_err()
        );
        assert!(
            validate_artifact_url(
                &feed,
                "https://updates.opusclient.com/launcher/Opus.exe",
                false
            )
            .is_err()
        );
    }

    #[test]
    fn downloads_and_verifies_feed_and_payload_over_loopback() {
        let pk_b64 = STANDARD.encode(TEST_PUBLIC);
        let sig_b64 = STANDARD.encode(TEST_SIGNATURE);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let manifest_json = serde_json::json!({
            "version": "2.0.0",
            "platforms": {
                "darwin-aarch64": {
                    "url": format!("http://{addr}/launcher/2.0.0/Opus-Client.app.tar.gz"),
                    "signature": sig_b64,
                    "sha256": hex_sha256(b"test"),
                }
            }
        })
        .to_string();

        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut req = [0u8; 2048];
                let _ = stream.read(&mut req);
                let resp = if idx == 0 {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        manifest_json.len(),
                        manifest_json
                    )
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/gzip\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest".to_owned()
                };
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let cfg = parse_configuration(
            Some(&pk_b64),
            Some(&format!("http://{addr}/latest.json")),
            true,
        )
        .unwrap();
        let pkg = tauri::async_runtime::block_on(async {
            let (manifest, artifact, dl_url) =
                fetch_launcher_manifest(&cfg, "darwin-aarch64", true).await?;
            download_and_verify_launcher(&cfg, &manifest, &artifact, &dl_url, |_, _| {}).await
        })
        .unwrap();
        server.join().unwrap();

        assert_eq!(pkg.version, "2.0.0");
        assert_eq!(pkg.bytes, b"test");
    }

    #[test]
    fn detects_semver_launcher_downgrades() {
        assert!(is_version_downgrade("0.1.6", "0.1.5"));
        assert!(is_version_downgrade("v1.0.0", "1.0.0-beta.1"));
        assert!(is_version_downgrade("1.0.0-beta.2", "1.0.0-beta.1"));
        assert!(!is_version_downgrade("0.1.5", "0.1.6"));
        assert!(!is_version_downgrade("0.1.6", "0.1.6"));
        assert!(!is_version_downgrade("1.0.0-beta.1", "1.0.0"));
    }
}
