#!/usr/bin/env bash
set -euo pipefail

installer_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Opus Installer DMG packaging requires macOS (Darwin)." >&2
  exit 1
fi

host_arch="$(uname -m)"
case "${host_arch}" in
  arm64) arch="arm64" ;;
  x86_64) arch="x64" ;;
  *) echo "Unsupported architecture: ${host_arch}" >&2; exit 1 ;;
esac

skip_build="0"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) skip_build="1"; shift ;;
    --arch) arch="${2:?--arch requires arm64 or x64}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 64 ;;
  esac
done

if [[ "${skip_build}" != "1" ]]; then
  bash "${installer_root}/scripts/build-installer-bundle.sh"
fi

target_root="${CARGO_TARGET_DIR:-${installer_root}/target}"
bundle="${target_root}/release/bundle/macos/Opus Installer.app"
bash "${installer_root}/scripts/assert-installer-bundle.sh" "${bundle}"

ver="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${bundle}/Contents/Info.plist" 2>/dev/null || echo "0.1.0")"
out_dmg="${target_root}/release/bundle/dmg/Opus-Installer-${ver}-macos-${arch}.dmg"
node "${installer_root}/scripts/create-installer-dmg.mjs" --bundle "${bundle}" --out "${out_dmg}"
hdiutil verify -quiet "${out_dmg}"
