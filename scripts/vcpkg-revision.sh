#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
revision=$(node -e "process.stdout.write(require('./vcpkg.json')['builtin-baseline'] ?? '')")
if [[ ! $revision =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Expected a pinned vcpkg commit in vcpkg.json.' >&2
  exit 1
fi
printf '%s\n' "$revision"
