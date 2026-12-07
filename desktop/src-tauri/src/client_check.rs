use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use url::Url;

const DEFAULT_BACKEND_URL: Option<&str> = option_env!("OPUS_DEFAULT_BACKEND_URL");
const PINNED_CLIENT_PUBLIC_KEY: Option<&str> = option_env!("OPUS_RELEASE_SIGNING_PUBLIC_KEY");
const FALLBACK_BACKEND_URL: &str = "https://api.opusclient.com";
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MINECRAFT_VERSION: &str = "1.8.9";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientReleaseManifest {
    pub version: String,
    pub channel: String,
    pub platform: String,
    pub minecraft_version: String,
    pub object_key: String,
    pub sha256: String,
    pub required_capability: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LatestReleaseResponse {
    manifest: ClientReleaseManifest,
    manifest_signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientCheckOutcome {
    Verified {
        channel: String,
        version: String,
        minecraft_version: String,
    },
    Pending(String),
    Unavailable(String),
}

pub fn current_client_platform() -> Result<&'static str, &'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("macos-arm64"),
        ("macos", "x86_64") => Ok("macos-x64"),
        ("windows", "x86_64") => Ok("windows-x64"),
        ("windows", "aarch64") => Ok("windows-arm64"),
        ("linux", "x86_64") => Ok("linux-x64"),
        ("linux", "aarch64") => Ok("linux-arm64"),
        _ => Err("Unsupported host platform"),
    }
}

pub fn resolve_backend_origin() -> Result<Url, String> {
    let runtime_override = if cfg!(debug_assertions) {
        std::env::var("OPUS_BACKEND_URL").ok()
    } else {
        None
    };
    let raw = runtime_override
        .or_else(|| DEFAULT_BACKEND_URL.map(ToOwned::to_owned))
        .unwrap_or_else(|| FALLBACK_BACKEND_URL.to_owned());
    parse_backend_origin(&raw, cfg!(debug_assertions))
}

pub fn parse_backend_origin(raw: &str, allow_loopback_http: bool) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|_| "Invalid backend URL".to_owned())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err("Backend URL must be a plain origin".to_owned());
    }
    match parsed.scheme() {
        "https" if parsed.port_or_known_default() == Some(443) => match parsed.host() {
            Some(url::Host::Domain(host))
                if host.contains('.') && !host.ends_with(".localhost") =>
            {
                Ok(parsed)
            }
            _ => Err("Backend URL requires a public HTTPS host".to_owned()),
        },
        "http" if allow_loopback_http => match parsed.host_str() {
            Some("127.0.0.1" | "localhost" | "::1") => Ok(parsed),
            _ => Err("Insecure HTTP backend URL is only allowed on loopback in debug".to_owned()),
        },
        _ => Err("Backend URL must use HTTPS".to_owned()),
    }
}

pub fn resolve_client_public_key() -> Option<[u8; 32]> {
    let runtime_override = if cfg!(debug_assertions) {
        std::env::var("OPUS_RELEASE_SIGNING_PUBLIC_KEY").ok()
    } else {
        None
    };
    let raw = runtime_override.or_else(|| PINNED_CLIENT_PUBLIC_KEY.map(ToOwned::to_owned))?;
    decode_ed25519_public_key(&raw).ok()
}

pub fn decode_ed25519_public_key(raw_b64: &str) -> Result<[u8; 32], &'static str> {
    let decoded = STANDARD
        .decode(raw_b64.trim())
        .map_err(|_| "Invalid Ed25519 public key base64")?;
    decoded
        .try_into()
        .map_err(|_| "Ed25519 public key must be 32 bytes")
}

pub fn verify_client_manifest(
    public_key: &[u8; 32],
    manifest: &ClientReleaseManifest,
    signature_b64: &str,
    expected_channel: &str,
    expected_platform: &str,
) -> Result<(), &'static str> {
    let safe_text = |value: &str, max: usize| {
        !value.is_empty()
            && value.len() <= max
            && value
                .bytes()
                .all(|b| (0x20..=0x7e).contains(&b) && !b"<>&".contains(&b))
    };

    if manifest.channel != expected_channel
        || manifest.platform != expected_platform
        || !matches!(expected_channel, "stable" | "beta")
        || manifest.minecraft_version != MINECRAFT_VERSION
        || !safe_text(&manifest.version, 64)
        || !safe_text(&manifest.platform, 48)
        || manifest
            .required_capability
            .as_ref()
            .is_some_and(|v| !safe_text(v, 128))
        || manifest.sha256.len() != 64
        || !manifest
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || manifest.object_key.len() > 512
        || !manifest.object_key.contains(&manifest.sha256)
        || manifest.object_key.starts_with('/')
        || manifest.object_key.contains("..")
        || manifest.object_key.split('/').any(str::is_empty)
        || !manifest
            .object_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
    {
        return Err("Invalid Client release manifest");
    }

    let raw_sig = STANDARD
        .decode(signature_b64.trim())
        .map_err(|_| "Invalid Client release signature")?;
    let json = serde_json::to_vec(manifest).map_err(|_| "Invalid Client release manifest")?;
    let mut payload = b"opus-release-v1\n".to_vec();
    payload.extend_from_slice(&json);

    UnparsedPublicKey::new(&ED25519, public_key)
        .verify(&payload, &raw_sig)
        .map_err(|_| "Client release signature verification failed")
}

pub async fn check_latest_client_release(
    origin: &Url,
    public_key: &[u8; 32],
    platform: &str,
) -> Result<ClientCheckOutcome, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(12))
        .user_agent(concat!("Opus-Installer/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "HTTP client unavailable".to_owned())?;

    for channel in ["stable", "beta"] {
        let mut endpoint = origin
            .join("/v1/releases/latest")
            .map_err(|_| "Invalid release endpoint".to_owned())?;
        endpoint
            .query_pairs_mut()
            .append_pair("channel", channel)
            .append_pair("platform", platform);

        let response = match client.get(endpoint).send().await {
            Ok(resp) => resp,
            Err(_) => {
                return Ok(ClientCheckOutcome::Unavailable(
                    "Unable to reach Opus release service for Client check.".to_owned(),
                ));
            }
        };

        if response.status() == reqwest::StatusCode::NOT_FOUND {
            continue;
        }
        if !response.status().is_success() {
            return Ok(ClientCheckOutcome::Unavailable(format!(
                "Client release service returned HTTP {}.",
                response.status().as_u16()
            )));
        }
        if response
            .content_length()
            .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
        {
            return Err("Client release response exceeded size bound.".to_owned());
        }
        let body = read_bounded_bytes(response, MAX_RESPONSE_BYTES).await?;
        let parsed: LatestReleaseResponse = serde_json::from_slice(&body)
            .map_err(|_| "Invalid Client release payload.".to_owned())?;

        // Tampered or forged manifest signatures must fail closed.
        verify_client_manifest(
            public_key,
            &parsed.manifest,
            &parsed.manifest_signature,
            channel,
            platform,
        )
        .map_err(|err| err.to_owned())?;

        return Ok(ClientCheckOutcome::Verified {
            channel: parsed.manifest.channel,
            version: parsed.manifest.version,
            minecraft_version: parsed.manifest.minecraft_version,
        });
    }

    Ok(ClientCheckOutcome::Pending(
        "No public Client release is published yet for this platform.".to_owned(),
    ))
}

async fn read_bounded_bytes(
    mut response: reqwest::Response,
    max: usize,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Failed reading Client release response.".to_owned())?
    {
        let next = bytes
            .len()
            .checked_add(chunk.len())
            .filter(|len| *len <= max)
            .ok_or_else(|| "Client release response exceeded size bound.".to_owned())?;
        bytes.reserve(next - bytes.len());
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn make_signed_fixture(
        channel: &str,
        platform: &str,
    ) -> ([u8; 32], ClientReleaseManifest, String) {
        let seed = [7u8; 32];
        let keypair = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let pubkey: [u8; 32] = keypair.public_key().as_ref().try_into().unwrap();
        let sha = "a".repeat(64);
        let manifest = ClientReleaseManifest {
            version: "0.1.0-beta.10".into(),
            channel: channel.into(),
            platform: platform.into(),
            minecraft_version: "1.8.9".into(),
            object_key: format!("releases/{channel}/{platform}/{sha}/client.zip"),
            sha256: sha,
            required_capability: None,
        };
        let mut msg = b"opus-release-v1\n".to_vec();
        msg.extend_from_slice(&serde_json::to_vec(&manifest).unwrap());
        let sig = STANDARD.encode(keypair.sign(&msg).as_ref());
        (pubkey, manifest, sig)
    }

    #[test]
    fn verifies_signed_client_manifest_and_rejects_tampering() {
        let (pubkey, mut manifest, sig) = make_signed_fixture("beta", "macos-arm64");
        assert!(verify_client_manifest(&pubkey, &manifest, &sig, "beta", "macos-arm64").is_ok());

        assert!(verify_client_manifest(&pubkey, &manifest, &sig, "stable", "macos-arm64").is_err());
        manifest.version = "9.9.9".into();
        assert!(verify_client_manifest(&pubkey, &manifest, &sig, "beta", "macos-arm64").is_err());
    }

    #[test]
    fn checks_stable_then_falls_back_to_verified_beta_on_loopback() {
        let (pubkey, manifest, sig) = make_signed_fixture("beta", "macos-arm64");
        let body = serde_json::json!({
            "id": 10,
            "manifest": manifest,
            "manifestSignature": sig,
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut req = [0u8; 2048];
                let _ = stream.read(&mut req);
                let resp = if idx == 0 {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                        .to_owned()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                };
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let origin = parse_backend_origin(&format!("http://{addr}"), true).unwrap();
        let outcome = tauri::async_runtime::block_on(check_latest_client_release(
            &origin,
            &pubkey,
            "macos-arm64",
        ))
        .unwrap();
        server.join().unwrap();

        assert_eq!(
            outcome,
            ClientCheckOutcome::Verified {
                channel: "beta".into(),
                version: "0.1.0-beta.10".into(),
                minecraft_version: "1.8.9".into(),
            }
        );
    }

    #[test]
    fn tampered_signature_from_backend_fails_closed() {
        let (pubkey, manifest, _) = make_signed_fixture("stable", "macos-arm64");
        let body = serde_json::json!({
            "id": 1,
            "manifest": manifest,
            "manifestSignature": STANDARD.encode([0u8; 64]),
        })
        .to_string();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req = [0u8; 2048];
            let _ = stream.read(&mut req);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let origin = parse_backend_origin(&format!("http://{addr}"), true).unwrap();
        let outcome = tauri::async_runtime::block_on(check_latest_client_release(
            &origin,
            &pubkey,
            "macos-arm64",
        ));
        server.join().unwrap();
        assert!(outcome.is_err());
    }
}
