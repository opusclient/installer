#!/usr/bin/env bash
set -euo pipefail

dmg_path="${1:?usage: assert-installer-dmg.sh <path-to.dmg>}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
installer_root="$(cd "${script_dir}/.." && pwd)"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "installer dmg check: requires macOS (Darwin)" >&2
  exit 1
fi

if [[ ! -f "${dmg_path}" || "${dmg_path}" != *.dmg ]]; then
  echo "installer dmg check: missing or invalid .dmg file: ${dmg_path}" >&2
  exit 1
fi

hdiutil verify -quiet "${dmg_path}"

if [[ -f "${dmg_path}.sha256" ]]; then
  (cd "$(dirname "${dmg_path}")" && shasum -a 256 -c "$(basename "${dmg_path}.sha256")" >/dev/null)
fi

mount_dir="$(mktemp -d /tmp/opus-installer-dmg-verify.XXXXXX)"
mounted="0"
cleanup() {
  if [[ "${mounted}" == "1" ]]; then
    hdiutil detach "${mount_dir}" -quiet >/dev/null 2>&1 || hdiutil detach "${mount_dir}" -force -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "${mount_dir}"
}
trap cleanup EXIT

hdiutil attach -mountpoint "${mount_dir}" -readonly -noverify -noautoopen -nobrowse -quiet "${dmg_path}"
mounted="1"

app_bundle="${mount_dir}/Opus Installer.app"
if [[ ! -d "${app_bundle}" ]]; then
  echo "installer dmg check: missing Opus Installer.app inside DMG" >&2
  exit 1
fi

bash "${script_dir}/assert-installer-bundle.sh" "${app_bundle}"

# A one-shot bootstrapper DMG must never tempt users to drag Opus Installer into /Applications.
if [[ -e "${mount_dir}/Applications" || -L "${mount_dir}/Applications" ]]; then
  echo "installer dmg check: one-shot bootstrapper DMG must not include an Applications symlink" >&2
  exit 1
fi

expected_icon="${installer_root}/desktop/src-tauri/icons/icon.icns"
dmg_vol_icon="${mount_dir}/.VolumeIcon.icns"
if [[ ! -s "${dmg_vol_icon}" ]] || ! cmp -s "${expected_icon}" "${dmg_vol_icon}"; then
  echo "installer dmg check: .VolumeIcon.icns missing or does not match Opus icon" >&2
  exit 1
fi

bg_tiff="${mount_dir}/.background/background.tiff"
if [[ ! -s "${bg_tiff}" ]]; then
  echo "installer dmg check: hidden Retina background image missing inside DMG" >&2
  exit 1
fi

ds_store="${mount_dir}/.DS_Store"
if [[ ! -s "${ds_store}" ]]; then
  echo "installer dmg check: missing .DS_Store inside DMG" >&2
  exit 1
fi

node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { pathToFileURL } from "node:url";

  const dsStorePath = process.argv[1];
  const modulePath = process.argv[2];
  const { parseDsStore, decodeBinaryPlist } = await import(pathToFileURL(modulePath).href);

  const parsed = parseDsStore(readFileSync(dsStorePath));
  const byKey = new Map(parsed.records.map((r) => [`${r.name}:${r.tag}`, r]));

  if (byKey.has("Applications:Iloc")) {
    throw new Error("One-shot installer DMG .DS_Store must not contain Applications:Iloc");
  }
  const appIloc = byKey.get("Opus Installer.app:Iloc");
  if (!appIloc || appIloc.dataType !== "blob" || appIloc.value.length !== 16) {
    throw new Error("Missing valid Iloc position for Opus Installer.app");
  }
  const bwsp = decodeBinaryPlist(byKey.get(".:bwsp").value);
  if (bwsp.ShowToolbar !== false || bwsp.ShowSidebar !== false || bwsp.ShowStatusBar !== false || bwsp.ShowPathbar !== false) {
    throw new Error("DMG Finder chrome must remain disabled in bwsp");
  }
  const icvp = decodeBinaryPlist(byKey.get(".:icvp").value);
  if (icvp.backgroundType !== 2 || !Buffer.isBuffer(icvp.backgroundImageAlias) || icvp.backgroundImageAlias.length < 16) {
    throw new Error("DMG icvp must declare picture background and valid AliasRecord");
  }
' "${ds_store}" "${script_dir}/macos-ds-store.mjs"

echo "installer dmg check: passed (${dmg_path})"
