#!/usr/bin/env bash
# Exercise the archive users receive, including extraction into a path with spaces.
set -euo pipefail
shopt -s nullglob
archives=(outputs/desktop/LumenSight-Desktop-*.{zip,tar.gz})
[[ ${#archives[@]} == 1 ]]
work=$(mktemp -d "${TMPDIR:-/tmp}/lumensight-smoke.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
stage="$work/LumenSight Smoke"
mkdir "$stage"
name=LumenSight
if [[ ${LUMEN_RELEASE_TAG:-} == *-nightly.* ]]; then name='LumenSight Nightly'; fi
launcher=$(dirname -- "$0")/../../desktop/tests/run-electron.mjs
case "$(uname -s)" in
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
if [[ $(uname -s) == Darwin ]]; then engine="$stage/$name.app/Contents/Resources/engine"; fi
bash "$(dirname -- "$0")/check-installed-guide.sh" "$engine"
if [[ $(uname -s) == Linux && -z ${DISPLAY:-} ]]; then
  xvfb-run -a node "$launcher" "$app" --desktop-smoke-test
else
  node "$launcher" "$app" --desktop-smoke-test
fi
