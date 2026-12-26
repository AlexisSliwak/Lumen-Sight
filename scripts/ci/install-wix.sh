#!/usr/bin/env bash
# Expose the WiX 3 executables to later CPack steps even on a fresh ARM runner.
set -euo pipefail
: "${GITHUB_PATH:?Expected a GitHub Actions runner}"
choco install wixtoolset --no-progress --yes
programs=$(node -p 'process.env["ProgramFiles(x86)"] || process.env.ProgramFiles + " (x86)"')
for bin in "$(cygpath -u "$programs")"/WiX\ Toolset\ v3.*/bin; do
  if [[ -f "$bin/candle.exe" && -f "$bin/light.exe" ]]; then
    cygpath -w "$bin" >> "$GITHUB_PATH"
    exit 0
  fi
done
echo 'WiX 3 did not install both candle.exe and light.exe.' >&2
exit 1
