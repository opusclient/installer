#!/usr/bin/env bash
set -euo pipefail

bundle_root="${1:?usage: assert-installer-bundle.sh <Opus Installer.app>}"
binary="${bundle_root}/Contents/MacOS/opus-installer"

if [[ ! -x "${binary}" ]]; then
  echo "installer check: missing executable: ${binary}" >&2
  exit 1
fi

for forbidden_dir in bootstrap opus-optim mc189-beta Minecraft.app launcher-media; do
  if [[ -e "${bundle_root}/Contents/Resources/${forbidden_dir}" ]]; then
    echo "installer check: lightweight installer must not embed runtime/launcher payload: ${forbidden_dir}" >&2
    exit 1
  fi
done

if [[ "$(uname -s)" == "Darwin" ]] && ! /usr/bin/codesign --verify --deep --strict "${bundle_root}" >/dev/null 2>&1; then
  echo "installer check: invalid application signature: ${bundle_root}" >&2
  exit 1
fi

linked_frameworks="$(otool -L "${binary}" 2>/dev/null || true)"
if rg -q '/System/Library/Frameworks/Security\.framework' <<<"${linked_frameworks}"; then
  echo "installer check: binary must not link Security.framework: ${bundle_root}" >&2
  exit 1
fi

bundle_strings="$(strings "${binary}" 2>/dev/null || true)"
if rg -i -q 'apple-native-keyring-store|keyring[_-]core|OPUS_R2_SECRET_ACCESS_KEY|OPUS_R2_ACCESS_KEY_ID' <<<"${bundle_strings}"; then
  echo "installer check: forbidden keyring or R2 secret marker detected: ${bundle_root}" >&2
  exit 1
fi

echo "installer bundle check: passed (${bundle_root})"
