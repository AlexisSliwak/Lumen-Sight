#!/usr/bin/env bash
# Exercise the real writer without exposing an operator keyring or a curl executable.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
[[ $(uname -s) == Linux ]]
build=$(cd -- "${1:?Expected the native build directory}" && pwd)
for tool in node openssl tar secret-tool gnome-keyring-daemon dbus-run-session xvfb-run; do
  command -v "$tool" >/dev/null || { echo "The editor writer test needs $tool." >&2; exit 1; }
done

profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
export HOME="$profile" XDG_RUNTIME_DIR="$profile/run" XDG_CONFIG_HOME="$profile/config"
export XDG_DATA_HOME="$profile/data" XDG_CACHE_HOME="$profile/cache" TMPDIR="$profile/tmp"
mkdir -m 700 "$profile"/{run,config,data,cache,tmp,bin}
ln -s "$(command -v secret-tool)" "$profile/bin/secret-tool"
unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS GNOME_KEYRING_CONTROL WAYLAND_DISPLAY
export SDL_VIDEO_DRIVER=x11 NO_PROXY=localhost,127.0.0.1,::1

# Keep display cleanup in the profile trap. A failing xvfb-run temp cleanup
# can mask a test failure and exit before stopping the virtual display.
: > "$profile/Xauthority"
# Resolve fixture programs before restricting PATH to the native session provider.
# shellcheck disable=SC2016
timeout 45s xvfb-run -a -f "$profile/Xauthority" dbus-run-session -- bash -euo pipefail -c '
  openssl rand -hex 32 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  export PATH="$HOME/bin"
  exec "$@"
' bash "$(command -v node)" tests/native_editor_local_world_integration.mjs \
  "$build/lumen_editor_native" "$build/lumen_editor" "$(command -v openssl)" \
  "$(command -v tar)" "$profile/bin/secret-tool"
