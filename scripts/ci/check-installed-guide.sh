#!/usr/bin/env bash
# Check the installed files, independent of the hosted guide build.
set -euo pipefail
root=${1:?Expected an installed engine directory}
for file in index.html styles.css app.js guide-{settings,state}.js models.js \
            og-v2.png apartment.webp lumen.svg manrope.woff2 manrope-LICENSE.txt three-LICENSE.txt \
            vendor/three.{core,module}.min.js; do
  if [[ ! -s "$root/guide/$file" ]]; then
    printf 'Missing offline guide asset %s\n' "$file" >&2
    exit 1
  fi
done
test -s "$root/THIRD-PARTY-NOTICES.txt"
if [[ -e "$root/guide/server" || -e "$root/guide/standalone.html" ]]; then
  echo 'The installed guide includes a duplicate hosting or portable copy.' >&2
  exit 1
fi

# Use the packaged runtime even in the Fedora container without a system Node.
node="$root/runtime/bin/node"
manifest="$root/app/package.json"
if [[ -f "$root/runtime/node.exe" ]]; then
  node="$root/runtime/node.exe"
  manifest=$(cygpath -am "$manifest")
fi
version=$("$node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$manifest")
tag=${LUMEN_RELEASE_TAG:-}
expected=${2:-${LUMEN_RELEASE_VERSION:-${tag#v}}}
if [[ -n $expected && $version != "$expected" ]] || \
   ! grep -Fq "<meta name=\"guide-version\" content=\"$version\">" "$root/guide/index.html"; then
  printf 'Installed guide and application must match the release (app %s, expected %s).\n' \
    "$version" "${expected:-$version}" >&2
  exit 1
fi
