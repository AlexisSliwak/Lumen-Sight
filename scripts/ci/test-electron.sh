#!/usr/bin/env bash
# Run the account flow only against a fresh, disposable Linux Secret Service.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
if [[ $(uname -s) != Linux ]]; then
  pnpm --dir desktop test
  exit
fi
for command in dbus-run-session secret-tool gnome-keyring-daemon openssl; do
  if ! command -v "$command" >/dev/null; then
    echo "The desktop authentication test requires $command." >&2
    exit 1
  fi
done
pnpm --dir desktop run build
(cd desktop && node --test tests/*.test.mjs)
binary=$(cd desktop && node -p 'require("electron")')
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  # Exercise the same spaced path and sandbox setup as a packaged Studio.
  cp -a -- "$(dirname -- "$binary")" "$profile/LumenSight Smoke"
  binary="$profile/LumenSight Smoke/electron"
  export CHROME_DEVEL_SANDBOX="$profile/chrome-sandbox"
  bash scripts/ci/prepare-electron-sandbox.sh "$profile/LumenSight Smoke"
fi
export HOME="$profile" XDG_RUNTIME_DIR="$profile/run" XDG_CONFIG_HOME="$profile/config"
export XDG_CACHE_HOME="$profile/cache" XDG_DATA_HOME="$profile/data"
mkdir -m 700 "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME"
unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS GNOME_KEYRING_CONTROL
export LUMEN_VERIFY_ACCOUNT=1
session=(dbus-run-session)
if [[ -z ${DISPLAY:-} ]]; then session=(xvfb-run -a dbus-run-session); fi
# The nested shell reads its own positional arguments.
# shellcheck disable=SC2016
"${session[@]}" -- bash -euo pipefail -c '
  openssl rand -hex 32 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  cd desktop
  node tests/run-electron.mjs "$1" . --verify-studio
' bash "$binary"
