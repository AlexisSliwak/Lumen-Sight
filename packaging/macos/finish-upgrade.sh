#!/bin/sh
# productbuild runs this after installing the self-contained app on volume $3.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
case "${3:-}" in /*) ;; *) exit 1 ;; esac
volume=$(cd -P "$3" && pwd -P)
volume=${volume%/}
bundle="$volume/Applications/LumenSight Editor.app/Contents"
if [ ! -x "$bundle/MacOS/lumen_editor_native" ] || [ ! -f "$bundle/Resources/app/dist/cli/desktop-service.js" ]; then
    echo "LumenSight Editor is incomplete in Applications. Keeping the previous launchers." >&2
    exit 1
fi

# An unrelated tool can own /usr/local/bin/lumen. Only unlink the exact
# wrappers from the previous package, never links or redirected directories.
retire_wrapper() (
    cd -P "$1" 2>/dev/null || exit 0
    [ "$(pwd -P)" = "$1" ] && [ -f "$2" ] && [ ! -L "$2" ] || exit 0
    fingerprint=$(shasum -a 256 < "$2")
    if [ "${fingerprint%% *}" = "$3" ]; then
        rm -f "./$2"
    fi
)
retire_wrapper "$volume/usr/local/bin" lumen \
    2aa0ee1b27b34485ba10cb0009c97aac6523013351681bd106b39d3a8505e02f
retire_wrapper "$bundle/MacOS" "LumenSight Editor" \
    488f2c1049a4e32f0ab72f7b3d0c8c9fbc9b2087589522ce19a04b21b20b3fa6
