#!/usr/bin/env bash
# Exercise the archive users receive, including extraction into a path with spaces.
set -euo pipefail
shopt -s nullglob
archives=(outputs/desktop/LumenSight-Desktop-*.*)
[[ ${#archives[@]} == 1 ]]
stage=$(mktemp -d "${TMPDIR:-/tmp}/LumenSight Smoke.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
name=LumenSight
if [[ ${LUMEN_RELEASE_TAG:-} == *-nightly.* ]]; then name='LumenSight Nightly'; fi
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    7z.exe x -bd -y "-o$(cygpath -aw "$stage")" "${archives[0]}" >/dev/null
    app="$stage/$name/LumenSight.exe" ;;
  Darwin)
    ditto -x -k "${archives[0]}" "$stage"
    codesign --verify --deep --strict "$stage/$name.app"
    app="$stage/$name.app/Contents/MacOS/Electron" ;;
  Linux)
    tar -xzf "${archives[0]}" -C "$stage"
    app="$stage/$name/LumenSight"
    if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
      # Hosted Ubuntu restricts user namespaces. Enable the Chromium sandbox
      # helper on this ephemeral runner, without changing the archive.
      sudo chown root:root "$stage/$name/chrome-sandbox"
      sudo chmod 4755 "$stage/$name/chrome-sandbox"
    fi ;;
  *) echo 'Unsupported desktop platform.' >&2; exit 2 ;;
esac
test -x "$app"
if [[ $(uname -s) == Linux && -z ${DISPLAY:-} ]]; then
  timeout 90s xvfb-run -a "$app" --desktop-smoke-test
else
  "$app" --desktop-smoke-test
fi
