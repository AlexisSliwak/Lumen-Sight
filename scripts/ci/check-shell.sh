#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
for file in scripts/*.sh scripts/ci/*.sh mobile/android/gradlew; do
  bash -n "$file"
  if LC_ALL=C grep -q $'\r' "$file"; then
    printf 'Expected LF line endings in %s\n' "$file" >&2
    exit 1
  fi
done
for workflow in .github/workflows/*.yml; do
  if grep -Eq '^[[:space:]]+run:' "$workflow" && ! grep -Eq '^    shell: bash[[:space:]]*$' "$workflow"; then
    printf 'Declare the Bash run default in %s\n' "$workflow" >&2
    exit 1
  fi
done
