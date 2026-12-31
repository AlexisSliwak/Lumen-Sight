#!/usr/bin/env bash
# Exercise the archive users receive, including extraction into a path with spaces.
set -euo pipefail
shopt -s nullglob
archives=(outputs/desktop/LumenSight-Desktop-*.{zip,tar.gz})
[[ ${#archives[@]} == 1 ]]
platform=$(uname -s)
scratch=$(cd -- "${TMPDIR:-/tmp}" && pwd -P)
work=$(mktemp -d "$scratch/lumensight-smoke.XXXXXXXX")
cleanup() {
  [[ ${work%/*} == "$scratch" && ${work##*/} == lumensight-smoke.???????? && ! -L $work ]] || return 1
  case "$platform" in
    MINGW*|MSYS*|CYGWIN*)
      # Windows can keep the extracted executable busy briefly after Studio exits.
      for delay in 0.1 0.2 0.4 0.8 1.6; do
        rm -rf -- "$work" 2>/dev/null && return 0
        sleep "$delay"
      done ;;
  esac
  rm -rf -- "$work"
}
trap cleanup EXIT
stage="$work/LumenSight Smoke"
mkdir "$stage"
name=LumenSight
if [[ ${LUMEN_RELEASE_TAG:-} == *-nightly.* ]]; then name='LumenSight Nightly'; fi
launcher=$(dirname -- "$0")/../../desktop/tests/run-electron.mjs
case "$platform" in
  MINGW*|MSYS*|CYGWIN*)
    7z.exe x -bd -y "-o$(cygpath -aw "$stage")" "${archives[0]}" >/dev/null
    # Node needs both paths in native form when MSYS conversion is disabled.
    launcher=$(cygpath -am "$launcher")
    app=$(cygpath -am "$stage/$name/LumenSight.exe") ;;
  Darwin)
    ditto -x -k "${archives[0]}" "$stage"
    codesign --verify --deep --strict "$stage/$name.app"
    app="$stage/$name.app/Contents/MacOS/Electron" ;;
  Linux)
    tar -xzf "${archives[0]}" -C "$stage"
    app="$stage/$name/LumenSight"
    if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
      export CHROME_DEVEL_SANDBOX="$work/chrome-sandbox"
      bash "$(dirname -- "$0")/prepare-electron-sandbox.sh" "$stage/$name"
    fi ;;
  *) echo 'Unsupported desktop platform.' >&2; exit 2 ;;
esac
test -x "$app"
engine="$stage/$name/resources/engine"
if [[ $platform == Darwin ]]; then engine="$stage/$name.app/Contents/Resources/engine"; fi
bash "$(dirname -- "$0")/check-installed-guide.sh" "$engine"
if [[ $platform == Linux && -z ${DISPLAY:-} ]]; then
  xvfb-run -a node "$launcher" "$app" --desktop-smoke-test
else
  node "$launcher" "$app" --desktop-smoke-test
fi
