#!/usr/bin/env bash
set -euo pipefail
kind=${1:?Expected deb, rpm, msi or pkg}
case "$kind" in deb|rpm|msi|pkg) ;; *) exit 2 ;; esac
version=${LUMEN_RELEASE_VERSION:?Expected the staged release version}
checker="$PWD/scripts/check-installation.mjs"
installer=${INSTALLER:?Set the exact CPack installer path}
test -f "$installer"
[[ "$installer" = /* ]] || installer="$PWD/$installer"
case "$kind" in
  msi)
    MSYS2_ARG_CONV_EXCL='*' msiexec.exe /i "$(cygpath -aw "$installer")" /qn /norestart
    root="$(cygpath -u "${PROGRAMFILES:-${ProgramFiles:?Windows installation root missing}}")/LumenSight/Lumen"
    "$root/runtime/node.exe" "$checker" "$root" "$version"
    editor="$root/native/lumen_editor_native.exe"
    "$editor" --startup-smoke-test --renderer=portable
    "$editor" --workspace-smoke-test --renderer=portable
    "$editor" --smoke-test --renderer=portable
    ;;
  pkg)
    bash "$(dirname -- "$0")/check-macos-package.sh" "$installer" io.lumensight.lumen.Runtime
    bundle='/Applications/LumenSight Editor.app'
    legacy='/Library/Application Support/LumenSight/Lumen'
    if [[ ${VERIFY_UPGRADES:-} == true ]]; then
      [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && -z ${LUMEN_RELEASE_TAG:-} ]]
      for path in "$bundle" "$legacy" /usr/local/bin/lumen; do
        [[ ! -e $path && ! -L $path ]]
      done
      if pkgutil --pkg-info io.lumensight.lumen >/dev/null 2>&1; then exit 1; fi
      work=$(mktemp -d)
      trap 'rm -rf -- "$work"' EXIT
      bash "$(dirname -- "$0")/stage-legacy-macos.sh" "$work/previous"
      pkgbuild --root "$work/previous" --identifier io.lumensight.lumen --version 0.8.0 \
        --install-location / "$work/previous.pkg"
      # Hide the staging copy only from the legacy fixture's relocatable installer.
      mv "$work/previous$bundle/Contents/Info.plist" "$work/previous-info.plist"
      sudo installer -pkg "$work/previous.pkg" -target /
      mv "$work/previous-info.plist" "$work/previous$bundle/Contents/Info.plist"
      [[ -x /usr/local/bin/lumen && -x "$bundle/Contents/MacOS/LumenSight Editor" ]]
    fi
    if ! sudo installer -pkg "$installer" -target /; then
      if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
        sudo grep -Ei 'lumensight|postinstall' /var/log/install.log | tail -n 30 >&2 || true
      fi
      exit 1
    fi
    pkgutil --pkg-info io.lumensight.lumen.Runtime
    if [[ ${VERIFY_UPGRADES:-} == true ]]; then
      [[ ! -e /usr/local/bin/lumen && ! -e "$bundle/Contents/MacOS/LumenSight Editor" ]]
      # A separate receipt owns the old payload. Never recursively remove it.
      pkgutil --pkg-info io.lumensight.lumen
      cmp "$work/previous$legacy/fixture" "$legacy/fixture"
      [[ -x "$work/previous$bundle/Contents/MacOS/LumenSight Editor" ]]
    fi
    export SDL_VIDEODRIVER=dummy SDL_RENDER_DRIVER=software
    root="$bundle/Contents/Resources"
    helper="$bundle/Contents/MacOS/lumen_session_keychain"
    test -x "$helper"
    cmp build-package/lumen_session_keychain "$helper"
    "$root/runtime/bin/node" tests/session_keychain_integration.mjs "$helper"
    "$root/runtime/bin/node" "$checker" "$root" "$version"
    editor="$root/../MacOS/lumen_editor_native"
    "$editor" --startup-smoke-test --renderer=portable
    "$editor" --workspace-smoke-test --renderer=portable
    "$editor" --smoke-test --renderer=portable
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
      # The source checkout can live below a private directory in the RPM job.
      script=$(mktemp --suffix=.mjs)
      trap 'rm -f -- "$script"' EXIT
      cp "$checker" "$script"
      chmod 644 "$script"
      cd /tmp
      "${as_user[@]}" bash -euo pipefail -s -- "$script" "$version" <<'DESKTOP'
export CHECK_INSTALLATION=$1 RELEASE_VERSION=$2
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
export HOME=$profile XDG_RUNTIME_DIR=$profile/run
export XDG_CONFIG_HOME=$HOME/config XDG_CACHE_HOME=$HOME/cache XDG_DATA_HOME=$HOME/data
mkdir -m 700 "$XDG_RUNTIME_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME"
unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS GNOME_KEYRING_CONTROL
# Startup should work even if no credential provider is available.
xvfb-run -a env DBUS_SESSION_BUS_ADDRESS=unix:path=/missing /opt/lumensight/native/lumen_editor_native --startup-smoke-test --renderer=portable
xvfb-run -a dbus-run-session -- bash -euo pipefail <<'KEYRING'
control=$(printf %s test-keyring | gnome-keyring-daemon --unlock --components=secrets)
eval "$control"
export GNOME_KEYRING_CONTROL
printf %s smoke-test | secret-tool store --label=LumenSight service lumen-installer-test
[[ $(secret-tool lookup service lumen-installer-test) == smoke-test ]]
/opt/lumensight/runtime/bin/node "$CHECK_INSTALLATION" /opt/lumensight "$RELEASE_VERSION"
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
