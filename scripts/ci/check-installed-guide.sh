#!/usr/bin/env bash
# Check the installed files, independent of the hosted guide build.
set -euo pipefail
root=${1:?Expected an installed engine directory}
for file in index.html styles.css app.js og-v2.png vendor/three.{core,module}.min.js; do
  if [[ ! -s "$root/guide/$file" ]]; then
    printf 'Missing offline guide asset %s\n' "$file" >&2
    exit 1
  fi
done
test -s "$root/THIRD-PARTY-NOTICES.txt"
if [[ -e "$root/guide/server" ]]; then
  echo 'The offline guide includes the hosting worker.' >&2
  exit 1
fi
