#!/usr/bin/env bash
# For disposable copies of Electron on GitHub's Ubuntu runners only.
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && $(uname -s) == Linux ]]
helper=${CHROME_DEVEL_SANDBOX:?Set a private path for the test helper}
[[ "$helper" != *" "* && ! -e "$helper" ]]
# Chromium treats the helper as a wrapper command and splits it on spaces.
# Its bundled copy takes precedence, so relocate it and leave the app in place.
mv -- "${1:?Expected the extracted application directory}/chrome-sandbox" "$helper"
sudo chown root:root "$helper"
sudo chmod 4755 "$helper"
