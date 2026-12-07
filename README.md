# Opus Installer

**Opus Installer** is the lightweight cross-platform web bootstrapper for **Opus Client** (built with **Tauri 2**, **Rust**, and **Preact**).

Users download one compact installer binary/DMG instead of a full game payload. On startup, Opus Installer:

1. **Checks Client Readiness:** Queries `GET /v1/releases/latest` on the Opus Backend (`https://api.opusclient.com`) and verifies the `opus-release-v1` Ed25519 manifest signature using the pinned public key.
2. **Checks & Downloads Slim Launcher from R2:** Fetches the static HTTPS launcher manifest (`latest.json`), streams the platform Slim Launcher package over HTTPS with bounded reads, verifies the minisign/Ed25519 signature (including signed version metadata) and SHA-256 digest.
3. **Installs Atomically:** Safely extracts the verified bundle (rejecting path traversal and symlink escapes), blocks installation if Opus Client or Minecraft is running, backs up any prior `Opus Client.app` / legacy `Opus Launcher.app` to Trash, and installs the new Slim Launcher.

## Build & Test

```sh
npm ci --prefix desktop
npm --prefix desktop run check
npm --prefix desktop test
node --test scripts/tests/*.test.mjs
cargo test --workspace --locked
```

Build lightweight macOS `.app` and `.dmg`:

```sh
npm --prefix desktop run tauri:build
npm --prefix desktop run tauri:build:dmg
```

### Provisioning Compile-Time Release Endpoints

Production builds embed public verification roots and endpoints at compile time (never secret keys):

| Variable | Purpose |
| --- | --- |
| `OPUS_DEFAULT_BACKEND_URL` | Public HTTPS Opus Backend origin (default `https://api.opusclient.com`) |
| `OPUS_RELEASE_SIGNING_PUBLIC_KEY` | Base64 32-byte Ed25519 public key for Client manifest checks |
| `OPUS_LAUNCHER_FEED_URL` | Static HTTPS URL to `latest.json` hosted on R2 / CDN |
| `OPUS_LAUNCHER_UPDATER_PUBLIC_KEY` | Base64 minisign public key matching the R2 Launcher archive signatures |

## Licensing

Dual-licensed under **MIT** ([LICENSE-MIT](LICENSE-MIT)) or **Apache-2.0** ([LICENSE-APACHE](LICENSE-APACHE)), at your option. See [LICENSE](LICENSE).
