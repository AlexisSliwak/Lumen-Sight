#!/usr/bin/env bash
# Regenerate the two committed source icons after a change to the studio mark.
# Ordinary application builds do not need librsvg.
set -euo pipefail
cd -- "$(dirname -- "$0")/../desktop/src"
command -v rsvg-convert >/dev/null
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT

render() {
  local channel=$1 top=$2 base=$3 border=$4 accent=$5
  {
    cat <<SVG
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="surface" x1="0" y1="0" x2="0.5" y2="1">
      <stop stop-color="$top"/><stop offset="1" stop-color="$base"/>
    </linearGradient>
    <linearGradient id="edge" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="$border"/><stop offset="1" stop-color="$base"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="14" fill="url(#surface)" stroke="url(#edge)" stroke-width="0.7"/>
  <g transform="translate(7 7.4) scale(1.22)" fill="none">
SVG
    sed -n "/<path / { s/#acf0d6/$accent/g; p; }" mark.svg
    echo '  </g></svg>'
  } | rsvg-convert > "$stage/icon-$channel.png"
  cp "$stage/icon-$channel.png" "icon-$channel.png"
}

render stable '#23463f' '#0c1718' '#59887b' '#acf0d6'
render nightly '#504178' '#181531' '#ab97e9' '#ded2ff'
