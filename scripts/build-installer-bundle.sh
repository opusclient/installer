#!/usr/bin/env bash
set -euo pipefail

installer_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for secret_name in OPUS_R2_ACCESS_KEY_ID OPUS_R2_SECRET_ACCESS_KEY OPUS_ADMIN_PASSWORD CLOUDFLARE_API_TOKEN; do
  if [[ -n "${!secret_name:-}" ]]; then
    echo "Refusing Installer build with publishing/management credentials in environment: ${secret_name}. Use a clean shell." >&2
    exit 2
  fi
done

target_triple=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      target_triple="${2:?--target requires a Rust target triple}"
      shift 2
      ;;
    --help|-h)
      echo "Usage: $0 [--target <rust-target-triple>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 64
      ;;
  esac
done

if [[ -z "${OPUS_RELEASE_SIGNING_PUBLIC_KEY:-}" ]]; then
  pub_file="${HOME}/.opus-signing/release-signing.pub"
  if [[ -f "${pub_file}" && ! -L "${pub_file}" ]]; then
    OPUS_RELEASE_SIGNING_PUBLIC_KEY="$(<"${pub_file}")"
    export OPUS_RELEASE_SIGNING_PUBLIC_KEY
  fi
fi

if [[ -z "${OPUS_LAUNCHER_UPDATER_PUBLIC_KEY:-}" ]]; then
  for updater_pub_file in \
    "${HOME}/.opus-signing/launcher-updater.pub" \
    "${HOME}/.opus-signing/launcher-updater.key.pub"; do
    if [[ -f "${updater_pub_file}" && ! -L "${updater_pub_file}" ]]; then
      OPUS_LAUNCHER_UPDATER_PUBLIC_KEY="$(<"${updater_pub_file}")"
      export OPUS_LAUNCHER_UPDATER_PUBLIC_KEY
      break
    fi
  done
fi

if [[ -z "${OPUS_RELEASE_SIGNING_PUBLIC_KEY:-}" ]]; then
  echo "Refusing Installer release build without OPUS_RELEASE_SIGNING_PUBLIC_KEY." >&2
  exit 2
fi
if [[ -z "${OPUS_LAUNCHER_UPDATER_PUBLIC_KEY:-}" ]]; then
  echo "Refusing Installer release build without OPUS_LAUNCHER_UPDATER_PUBLIC_KEY." >&2
  exit 2
fi

export OPUS_DEFAULT_BACKEND_URL="${OPUS_DEFAULT_BACKEND_URL:-https://api.opusclient.com}"
if [[ -n "${OPUS_LAUNCHER_UPDATER_PUBLIC_KEY:-}" && -z "${OPUS_LAUNCHER_FEED_URL:-}" ]]; then
  export OPUS_LAUNCHER_FEED_URL="https://dl.opusclient.com/launcher/latest.json"
fi

cd "${installer_root}/desktop"
if [[ "$(uname -s)" == "Darwin" ]]; then
  tauri_args=(build --bundles app)
else
  # On Windows and Linux, distribute a standalone one-shot bootstrapper binary
  # rather than an OS installer package that installs "Opus Installer" itself.
  tauri_args=(build --no-bundle)
fi
if [[ -n "${target_triple}" ]]; then
  tauri_args+=(--target "${target_triple}")
fi
npm exec -- tauri "${tauri_args[@]}"

if [[ "$(uname -s)" == "Darwin" ]]; then
  target_root="${CARGO_TARGET_DIR:-${installer_root}/target}"
  bundle=""
  for candidate in \
    "${target_root}/${target_triple}/release/bundle/macos/Opus Installer.app" \
    "${target_root}/release/bundle/macos/Opus Installer.app"; do
    if [[ -d "${candidate}" ]]; then
      bundle="${candidate}"
      break
    fi
  done
  if [[ -z "${bundle}" ]]; then
    echo "Unable to locate Opus Installer.app bundle" >&2
    exit 1
  fi
  /usr/bin/codesign --force --deep --sign - "${bundle}"
  bash "${installer_root}/scripts/assert-installer-bundle.sh" "${bundle}"
fi
