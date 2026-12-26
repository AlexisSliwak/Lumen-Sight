#!/usr/bin/env bash
# Inspect the package Installer will read, including its component-level relocation policy.
set -euo pipefail
package=${1:?Expected a macOS product archive}
identifier=${2:?Expected the Runtime receipt identifier}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
pkgutil --expand "$package" "$work/expanded"
info=$(find "$work/expanded" -type f -name PackageInfo)
if [[ ! -f $info ]] || [[ $(xmllint --nonet --xpath 'string(/pkg-info/@identifier)' "$info") != "$identifier" ]]; then
  echo "Expected one $identifier component." >&2
  exit 1
fi
if [[ $(xmllint --nonet --xpath 'count(/pkg-info/relocate/bundle)' "$info") != 0 ]]; then
  echo "Installer can redirect $identifier to a different copy." >&2
  exit 1
fi
echo "Verified $identifier has no bundle relocation rules."
