#!/usr/bin/env bash
# Reproduce the old package layout and exact wrapper bytes on a disposable volume.
set -euo pipefail
volume=${1:?Expected a new staging directory}
mkdir "$volume"
contents="$volume/Applications/LumenSight Editor.app/Contents"
legacy="$volume/Library/Application Support/LumenSight/Lumen"
mkdir -p "$volume/usr/local/bin" "$contents/MacOS" "$legacy"
printf 'previous package\n' > "$legacy/fixture"
sed -e 's/@PROJECT_VERSION@/0.8.0/g' -e 's/lumen_editor_native/LumenSight Editor/g' \
  "$(dirname -- "$0")/../../packaging/macos/Info.plist.in" > "$contents/Info.plist"
cat > "$volume/usr/local/bin/lumen" <<'CLI'
#!/bin/sh
export LUMEN_APP_ROOT="/Library/Application Support/LumenSight/Lumen"
exec "/Library/Application Support/LumenSight/Lumen/runtime/bin/node" "/Library/Application Support/LumenSight/Lumen/app/dist/cli/main.js" "$@"
CLI
cat > "$contents/MacOS/LumenSight Editor" <<'EDITOR'
#!/bin/sh
exec "/Library/Application Support/LumenSight/Lumen/native/lumen_editor_native" "$@"
EDITOR
chmod 755 "$volume/usr/local/bin/lumen" "$contents/MacOS/LumenSight Editor"
