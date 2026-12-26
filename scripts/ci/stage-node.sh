#!/usr/bin/env bash
set -euo pipefail
node_path=$(node -p 'process.execPath')
if [[ ${RUNNER_OS:-} == Windows ]]; then
  node_path=$(cygpath -u "$node_path")
  destination=.runtime/node/node.exe
else
  destination=.runtime/node/bin/node
fi
mkdir -p "$(dirname "$destination")" .vcpkg-cache
cp "$node_path" "$destination"
for license in "$(dirname "$node_path")/LICENSE" "$(dirname "$(dirname "$node_path")")/LICENSE"; do
  if [[ -f "$license" ]]; then
    cp "$license" .runtime/node/LICENSE
    exit 0
  fi
done
echo 'The pinned Node distribution must include its LICENSE.' >&2
exit 1
