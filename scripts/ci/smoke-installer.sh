#!/usr/bin/env bash
set -euo pipefail
kind=${1:?Expected deb, rpm, msi or pkg}
case "$kind" in deb|rpm|msi|pkg) ;; *) exit 2 ;; esac
installer=${INSTALLER:?Set the exact CPack installer path}
test -f "$installer"
[[ "$installer" = /* ]] || installer="$PWD/$installer"
case "$kind" in
  msi)
    MSYS2_ARG_CONV_EXCL='*' msiexec.exe /i "$(cygpath -aw "$installer")" /qn /norestart
    root="$(cygpath -u "${ProgramFiles:?Windows installation root missing}")/LumenSight/Lumen"
    editor="$root/native/lumen_editor_native.exe"
    "$editor" --workspace-smoke-test --renderer=portable
    "$editor" --smoke-test --renderer=portable
    ;;
  pkg)
    sudo installer -pkg "$installer" -target /
    export SDL_VIDEODRIVER=dummy SDL_RENDER_DRIVER=software
    root='/Library/Application Support/LumenSight/Lumen'
    '/Applications/LumenSight Editor.app/Contents/MacOS/LumenSight Editor' --workspace-smoke-test --renderer=portable
    "$root/native/lumen_editor_native" --smoke-test --renderer=portable
    ;;
  deb|rpm)
    if [[ $kind == deb ]]; then
      sudo apt-get install --yes "$installer"
    else
      dnf install --assumeyes "$installer"
    fi
    root=/opt/lumensight
    test -f /usr/share/applications/lumensight.desktop
    command -v secret-tool >/dev/null
    # The Fedora container installs as root. Exercise desktop credentials as
    # an unprivileged user with a private home, including on hosted runners.
    as_user=()
    if (( EUID == 0 )); then as_user=(runuser -u nobody --); fi
    (
      cd /tmp
      "${as_user[@]}" bash -euo pipefail <<'DESKTOP'
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
export HOME=$profile XDG_RUNTIME_DIR=$profile/run
export XDG_CONFIG_HOME=$HOME/config XDG_CACHE_HOME=$HOME/cache XDG_DATA_HOME=$HOME/data
mkdir -m 700 "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME"
unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS GNOME_KEYRING_CONTROL
xvfb-run -a dbus-run-session -- bash -euo pipefail <<'KEYRING'
control=$(printf %s test-keyring | gnome-keyring-daemon --unlock --components=secrets)
eval "$control"
export GNOME_KEYRING_CONTROL
printf %s smoke-test | secret-tool store --label=LumenSight service lumen-installer-test
[[ $(secret-tool lookup service lumen-installer-test) == smoke-test ]]
/opt/lumensight/native/lumen_editor_native --workspace-smoke-test --renderer=portable
KEYRING
# A different user may already own the former shared smoke path.
mkdir -m 755 "$profile/tmp"
printf 'untouched\n' >"$profile/tmp/lumensight-renderer-smoke"
xvfb-run -a env TMPDIR="$profile/tmp" /opt/lumensight/native/lumen_editor_native --smoke-test --renderer=portable
[[ $(stat -c %a "$profile/tmp") == 755 ]]
[[ $(cat "$profile/tmp/lumensight-renderer-smoke") == untouched ]]
[[ -z $(find "$profile/tmp" -maxdepth 1 -name 'lumensight-renderer-smoke-*' -print -quit) ]]
DESKTOP
    )
    ;;
esac
bash "$(dirname -- "$0")/check-installed-guide.sh" "$root"
