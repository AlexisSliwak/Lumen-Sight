#!/usr/bin/env bash
# Git Bash on a native Windows host. These digests belong to the vcpkg commit
# pinned in activate.sh and the CI workflows.
set -euo pipefail
root=${1:?Provide the vcpkg checkout}
version=2026-07-13
if ! tr -d '\r' < "$root/scripts/vcpkg-tool-metadata.txt" |
    grep -Fx "VCPKG_TOOL_RELEASE_TAG=$version" >/dev/null; then
  echo 'Update the Windows bootstrap digests for this vcpkg revision.' >&2
  exit 1
fi
case "${RUNNER_ARCH:-${PROCESSOR_ARCHITECTURE:-}}" in
  ARM64|arm64)
    file=vcpkg-arm64.exe
    sha=8d87ed438db65b0015f624693612cb79d8c35908348c194984c23b63a2da0211 ;;
  X64|AMD64|x64)
    file=vcpkg.exe
    sha=67958c6a13a35130ff8035bef33097ffe3376a6708577a826cfa41fa592db611 ;;
  *) echo 'Use an ARM64 or x64 Windows host.' >&2; exit 1 ;;
esac
cd "$root"
if [[ -f vcpkg.exe ]] && printf '%s  vcpkg.exe\n' "$sha" | sha256sum -c - >/dev/null 2>&1; then
  exit 0
fi
temp=$(mktemp ./vcpkg-download.XXXXXXXX)
trap 'rm -f -- "$temp"' EXIT
curl --proto '=https' --proto-redir '=https' -fLsS --retry 3 \
  -o "$temp" "https://github.com/microsoft/vcpkg-tool/releases/download/$version/$file"
printf '%s  %s\n' "$sha" "$temp" | sha256sum -c -
mv -f -- "$temp" vcpkg.exe
