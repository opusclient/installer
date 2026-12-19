#!/usr/bin/env bash
set -euo pipefail

installer_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Opus Installer DMG packaging requires macOS (Darwin)." >&2
  exit 1
fi

host_arch="$(uname -m)"
case "${host_arch}" in
  arm64) default_arch="arm64" ;;
  x86_64) default_arch="x64" ;;
  *) echo "Unsupported architecture: ${host_arch}" >&2; exit 1 ;;
esac

arch="${default_arch}"
skip_build="0"
bundle_path=""
output_path=""
sign_identity="${OPUS_DMG_SIGNING_IDENTITY:-${APPLE_SIGNING_IDENTITY:-}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) skip_build="1"; shift ;;
    --arch) arch="${2:?--arch requires arm64, x64, or universal}"; shift 2 ;;
    --bundle) bundle_path="${2:?--bundle requires a path to Opus Installer.app}"; shift 2 ;;
    --out) output_path="${2:?--out requires an output .dmg path}"; shift 2 ;;
    --sign) sign_identity="${2:?--sign requires a codesign identity}"; shift 2 ;;
    --help|-h)
      echo "Usage: bash scripts/build-installer-dmg.sh [--arch <arm64|x64|universal>] [--bundle <path>] [--out <path>] [--sign <identity>] [--skip-build]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 64 ;;
  esac
done

target_triple=""
required_rust_targets=()
case "${arch}" in
  arm64)
    target_triple="aarch64-apple-darwin"
    required_rust_targets=("aarch64-apple-darwin")
    ;;
  x64)
    target_triple="x86_64-apple-darwin"
    required_rust_targets=("x86_64-apple-darwin")
    ;;
  universal)
    target_triple="universal-apple-darwin"
    required_rust_targets=("aarch64-apple-darwin" "x86_64-apple-darwin")
    ;;
  *)
    echo "Invalid --arch '${arch}': expected arm64, x64, or universal" >&2
    exit 64
    ;;
esac

if [[ -z "${bundle_path}" && "${skip_build}" != "1" ]]; then
  installed_targets="$(cd "${installer_root}" && rustup target list --installed)"
  for req_target in "${required_rust_targets[@]}"; do
    if ! grep -qx "${req_target}" <<<"${installed_targets}"; then
      echo "Missing Rust target '${req_target}' for --arch ${arch}. Install with: rustup target add ${req_target}" >&2
      exit 1
    fi
  done
  if [[ "${arch}" == "${default_arch}" ]]; then
    bash "${installer_root}/scripts/build-installer-bundle.sh"
  else
    bash "${installer_root}/scripts/build-installer-bundle.sh" --target "${target_triple}"
  fi
fi

target_root="${CARGO_TARGET_DIR:-${installer_root}/target}"
if [[ -z "${bundle_path}" ]]; then
  for candidate in \
    "${target_root}/${target_triple}/release/bundle/macos/Opus Installer.app" \
    "${target_root}/release/bundle/macos/Opus Installer.app"; do
    if [[ -d "${candidate}" ]]; then
      bundle_path="${candidate}"
      break
    fi
  done
fi

if [[ -z "${bundle_path}" || ! -d "${bundle_path}" ]]; then
  echo "Unable to locate Opus Installer.app bundle. Build it first or pass --bundle." >&2
  exit 1
fi

bash "${installer_root}/scripts/assert-installer-bundle.sh" "${bundle_path}"

ver="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${bundle_path}/Contents/Info.plist" 2>/dev/null || echo "0.1.0")"
if [[ -z "${output_path}" ]]; then
  bundle_parent="$(cd "$(dirname "${bundle_path}")/.." && pwd)"
  output_path="${bundle_parent}/dmg/Opus-Installer-${ver}-macos-${arch}.dmg"
fi

dmg_args=(--bundle "${bundle_path}" --out "${output_path}")
if [[ -n "${sign_identity}" ]]; then
  dmg_args+=(--sign "${sign_identity}")
fi

node "${installer_root}/scripts/create-installer-dmg.mjs" "${dmg_args[@]}"
bash "${installer_root}/scripts/assert-installer-dmg.sh" "${output_path}"
