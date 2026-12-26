#!/usr/bin/env bash
# Only hosted CI runners or disposable Linux containers may change installed software.
set -euo pipefail
kind=${1:?Expected deb, rpm, msi or pkg}
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ||
   ( $(uname -s) == Linux && -e /.dockerenv && ( $kind == rpm || $kind == deb ) ) ]]
shopt -s nullglob
packages=("$PWD"/outputs/desktop/LumenSight-Desktop-*."$kind")
[[ ${#packages[@]} == 1 ]]
installer=${packages[0]}
title=LumenSight
package=lumensight-studio
identifier=io.lumensight.studio
if [[ ${LUMEN_RELEASE_TAG:-} == *-nightly.* ]]; then
  title='LumenSight Nightly'
  package+=-nightly
  identifier+=.nightly
fi
launcher="$PWD/desktop/tests/run-electron.mjs"
case "$kind" in
  msi)
    arch=$(node -p 'process.arch')
    root="$(cygpath -u "${ProgramFiles:?}")/LumenSight/$title Studio $arch"
    menu="$(cygpath -u "${ProgramData:?}")/Microsoft/Windows/Start Menu/Programs/LumenSight/$title ($arch).lnk"
    [[ ! -e $root && ! -e $menu ]]
    installer=$(cygpath -aw "$installer")
    MSYS2_ARG_CONV_EXCL='*' msiexec.exe /i "$installer" /qn /norestart
    test -e "$menu"
    app="$root/LumenSight.exe"
    engine="$root/resources/engine"
    ;;
  pkg)
    root="/Applications/$title.app"
    [[ ! -e $root && ! -L $root ]]
    # Record existing receipts so even a Stable smoke test leaves other channels alone.
    prior=$(pkgutil --pkgs)
    sudo installer -pkg "$installer" -target /
    codesign --verify --deep --strict "$root"
    app="$root/Contents/MacOS/Electron"
    engine="$root/Contents/Resources/engine"
    ;;
  deb|rpm)
    root="/opt/$package"
    menu="/usr/share/applications/$package.desktop"
    icon="/usr/share/pixmaps/$package.png"
    [[ ! -e $root && ! -e $menu && ! -e $icon ]]
    if [[ $kind == deb ]]; then
      sudo apt-get install --yes "$installer"
    else
      dnf install --assumeyes "$installer"
    fi
    app="$root/LumenSight"
    engine="$root/resources/engine"
    grep -Fxq "Exec=$app" "$menu"
    test -s "$icon"
    [[ $(stat -c '%u:%g:%a' "$root/chrome-sandbox") == 0:0:4755 ]]
    command -v secret-tool >/dev/null
    ;;
  *) exit 2 ;;
esac
test -x "$app"
bash scripts/ci/check-installed-guide.sh "$engine"
if [[ $kind == rpm ]]; then
  # Fedora jobs run inside a container without the Chromium namespace sandbox.
  # The same Electron payload is exercised graphically on the matching Ubuntu runner.
  ldd "$app" > /tmp/studio-dependencies
  ! grep -q 'not found' /tmp/studio-dependencies || exit 1
  runuser -u nobody -- env ELECTRON_RUN_AS_NODE=1 "$app" -e \
    'if (!process.versions.electron) process.exit(1)'
  runuser -u nobody -- env SDL_VIDEODRIVER=dummy SDL_RENDER_DRIVER=software \
    "$engine/native/lumen_editor_native" --smoke-test --renderer=portable
elif [[ $kind == deb ]]; then
  xvfb-run -a node "$launcher" "$app" --desktop-smoke-test
else
  node "$launcher" "$app" --desktop-smoke-test
fi

case "$kind" in
  msi) MSYS2_ARG_CONV_EXCL='*' msiexec.exe /x "$installer" /qn /norestart ;;
  pkg)
    # This job installed just this application bundle on a clean runner.
    [[ $root == '/Applications/LumenSight.app' || $root == '/Applications/LumenSight Nightly.app' ]]
    sudo rm -rf -- "$root"
    while read -r receipt; do
      if [[ $receipt == "$identifier" || $receipt == "$identifier".* ]] &&
          ! grep -Fxq "$receipt" <<< "$prior"; then
        sudo pkgutil --forget "$receipt"
      fi
    done < <(pkgutil --pkgs)
    ;;
  deb) sudo apt-get remove --yes "$package" ;;
  rpm) dnf remove --assumeyes --no-autoremove "$package" ;;
esac
[[ ! -e $root && ! -e ${menu:-$app} && ! -e ${icon:-$app} ]]
