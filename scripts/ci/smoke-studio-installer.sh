#!/usr/bin/env bash
# Only hosted CI runners or disposable Linux containers may change installed software.
set -euo pipefail
kind=${1:?Expected deb, rpm, msi or pkg}
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ||
   ( $(uname -s) == Linux && -e /.dockerenv && ( $kind == rpm || $kind == deb ) ) ]]
shopt -s nullglob
packages=("$PWD"/outputs/desktop/LumenSight-Desktop-*."$kind")
[[ ${#packages[@]} == 1 ]]
initial=${packages[0]}
launcher="$PWD/desktop/tests/run-electron.mjs"

select_package() {
  installer=$1
  local name=${installer##*/}
  name=${name#LumenSight-Desktop-}
  version=${name%-*-*}
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-nightly\.[0-9]{12}\.[0-9]+)?$ ]]
  export LUMEN_RELEASE_TAG="v$version" LUMEN_RELEASE_VERSION="$version"
  title=LumenSight
  package=lumensight-studio
  identifier=io.lumensight.studio
  if [[ $version == *-nightly.* ]]; then
    title='LumenSight Nightly'
  fi
  case "$kind" in
    msi)
      local arch
      arch=$(node -p 'process.arch')
      root="$(cygpath -u "${PROGRAMFILES:-${ProgramFiles:?Windows installation root missing}}")/LumenSight/LumenSight Studio $arch"
      menu="$(cygpath -u "${PROGRAMDATA:-${ProgramData:?Windows common data root missing}}")/Microsoft/Windows/Start Menu/Programs/LumenSight/LumenSight ($arch).lnk"
      app="$root/LumenSight.exe"
      engine="$root/resources/engine"
      node="$engine/runtime/node.exe"
      ;;
    pkg)
      bash "$(dirname -- "$0")/check-macos-package.sh" "$installer" "$identifier.Runtime"
      root="/Applications/LumenSight.app"
      app="$root/Contents/MacOS/Electron"
      engine="$root/Contents/Resources/engine"
      node="$engine/runtime/bin/node"
      ;;
    deb|rpm)
      root="/opt/$package"
      menu="/usr/share/applications/$package.desktop"
      icon="/usr/share/pixmaps/$package.png"
      app="$root/LumenSight"
      engine="$root/resources/engine"
      node="$engine/runtime/bin/node"
      ;;
    *) exit 2 ;;
  esac
}

absent() {
  [[ ! -e $root && ! -L $root && ! -e ${menu:-$app} && ! -e ${icon:-$app} ]]
}

install_package() {
  case "$kind" in
    msi) MSYS2_ARG_CONV_EXCL='*' msiexec.exe /i "$(cygpath -aw "$1")" /qn /norestart ;;
    pkg) sudo installer -pkg "$1" -target / ;;
    deb) sudo apt-get install --yes --allow-downgrades "$1" ;;
    rpm) dnf "${2:-install}" --assumeyes "$1" ;;
  esac
}

verify_package() {
  printf 'Checking installed %s %s (%s)\n' "$title" "$version" "$kind"
  if [[ ! -x $app ]]; then
    echo "Missing installed application at $app" >&2
    exit 1
  fi
  case "$kind" in
    msi) test -e "$menu" ;;
    pkg)
      codesign --verify --deep --strict "$root"
      pkgutil --pkg-info "$identifier.Runtime"
      "$node" tests/session_keychain_integration.mjs "$engine/native/lumen_session_keychain"
      [[ $(plutil -extract CFBundleIdentifier raw "$root/Contents/Info.plist") == "$identifier" ]]
      ;;
    deb|rpm)
      grep -Fxq "Exec=$app" "$menu"
      test -s "$icon"
      [[ $(stat -c '%u:%g:%a' "$root/chrome-sandbox") == 0:0:4755 ]]
      command -v secret-tool >/dev/null
      test -x /usr/bin/pkexec
      ;;
  esac
  bash scripts/ci/check-installed-guide.sh "$engine" "$version"
  "$node" --input-type=module - "$engine" "$work" "$version" <<'JS'
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [engine, profile, version] = process.argv.slice(2);
const manifest = JSON.parse(await readFile(join(engine,'../app/package.json'),'utf8'));
assert.deepEqual([manifest.version,manifest.platform,manifest.arch],[version,process.platform,process.arch]);
const settings = await import(pathToFileURL(join(engine,'app/dist/cli/services/studio-settings.js')));
const saved = settings.loadPreferences(profile);
assert.equal(saved.warning,'');
if (!existsSync(join(profile,'expected'))) {
  assert.equal(saved.value.channel, 'stable');
  assert.equal(saved.askForUpdates, true);
  settings.savePreferences(profile, {...saved.value,channel:'nightly'}, saved);
}
const checked = settings.loadPreferences(profile);
assert.equal(checked.value.channel, 'nightly');
assert.equal(checked.askForUpdates,true);
assert.equal(checked.automaticDownloads,false);
JS
  if [[ $kind == rpm ]]; then
    # The Fedora container lacks the Chromium sandbox. Ubuntu exercises the
    # same Linux payload graphically on the matching CPU.
    ldd "$app" > "$work/dependencies"
    if grep -q 'not found' "$work/dependencies"; then cat "$work/dependencies"; exit 1; fi
    runuser -u nobody -- env ELECTRON_RUN_AS_NODE=1 "$app" -e \
      'if (!process.versions.electron) process.exit(1)'
    runuser -u nobody -- env SDL_VIDEODRIVER=dummy SDL_RENDER_DRIVER=software \
      "$engine/native/lumen_editor_native" --smoke-test --renderer=portable
  elif [[ $kind == deb ]]; then
    xvfb-run -a node "$launcher" "$app" --desktop-smoke-test
  else
    node "$launcher" "$app" --desktop-smoke-test
  fi
}

remove_package() {
  case "$kind" in
    msi) MSYS2_ARG_CONV_EXCL='*' msiexec.exe /x "$(cygpath -aw "$installer")" /qn /norestart ;;
    pkg)
      [[ $root == '/Applications/LumenSight.app' ]]
      sudo rm -rf -- "$root"
      while read -r receipt; do
        if [[ $receipt == "$identifier" || $receipt == "$identifier".* ]] &&
            ! grep -Fxq "$receipt" "$work/receipts"; then
          sudo pkgutil --forget "$receipt"
        fi
      done < <(pkgutil --pkgs)
      ;;
    deb) sudo apt-get remove --yes "$package" ;;
    rpm) dnf remove --assumeyes --no-autoremove "$package" ;;
  esac
  absent
}

case ${2:-} in ''|--upgrade|--step) ;; *) exit 2 ;; esac
requested=${LUMEN_RELEASE_TAG:-}
select_package "$initial"
[[ -z $requested || $requested == "$LUMEN_RELEASE_TAG" ]]
steps=(install)
if [[ ${2:-} == --upgrade || ( ${2:-} == --step && ${VERIFY_UPGRADES:-} == true ) ]]; then
  [[ $title == LumenSight ]]
  original_root=$root
  original_shortcut=${menu:-$app}
  previews=("$PWD"/outputs/upgrade/LumenSight-Desktop-"$version"-nightly.*."$kind")
  [[ ${#previews[@]} == 2 ]]
  steps+=(nightly reject advance restore)
fi
steps+=(remove)

# Windows uses separate Actions steps so a lost host leaves a checkpoint.
# Require the same sequence and profile as the single-process test.
if [[ ${2:-} == --step ]]; then
  [[ $kind == msi && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
  work="$PWD/outputs/studio-smoke"
  if [[ ${3:?Missing installation step} == install ]]; then
    mkdir "$work"
    printf '%s\n' "${steps[@]}" > "$work/remaining"
  fi
  read -r expected < "$work/remaining"
  [[ $3 == "$expected" ]] || { echo "Expected $expected before $3." >&2; exit 1; }
  steps=("$3")
else
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  if [[ $kind == pkg ]]; then pkgutil --pkgs > "$work/receipts"; fi
fi

for step in "${steps[@]}"; do
  case "$step" in
    install)
      absent
      install_package "$installer"
      verify_package
      cp "$work/preferences.json" "$work/expected"
      ;;
    nightly|reject)
      select_package "${previews[0]}"
      [[ $root == "$original_root" && ${menu:-$app} == "$original_shortcut" ]]
      if [[ $step == nightly ]]; then
        install_package "$installer" downgrade
      else
        head -c 128 "${previews[1]}" > "$work/interrupted.$kind"
        if install_package "$work/interrupted.$kind"; then
          echo 'An incomplete package was accepted.' >&2
          exit 1
        fi
      fi
      verify_package
      ;;
    advance|restore)
      if [[ $step == advance ]]; then select_package "${previews[1]}"; else select_package "$initial"; fi
      [[ $root == "$original_root" && ${menu:-$app} == "$original_shortcut" ]]
      install_package "$installer"
      verify_package
      ;;
    remove) remove_package ;;
    *) exit 2 ;;
  esac
  cmp "$work/expected" "$work/preferences.json"
done
if [[ ${2:-} == --step ]]; then
  tail -n +2 "$work/remaining" > "$work/next"
  mv "$work/next" "$work/remaining"
fi
