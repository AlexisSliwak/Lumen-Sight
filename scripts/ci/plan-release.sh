#!/usr/bin/env bash
# Plan only on the current default branch. A manual run can repeat a nightly
# for an unchanged revision, with a new tag and new archives.
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${GITHUB_OUTPUT:?}" "${DEFAULT_BRANCH:?}"
[[ $GITHUB_REF == "refs/heads/$DEFAULT_BRANCH" ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
channel=${CHANNEL:-nightly}
version=$(node --input-type=module <<'JS'
import {readFile} from 'node:fs/promises';
import {mobileStores, releaseVersion} from './scripts/release.mjs';
const read = async p => JSON.parse(await readFile(p + '/package.json','utf8'));
const root = await read('.');
releaseVersion(root.version);
for (const path of ['desktop','edge','cloud-worker','guide-site','mobile']) {
  const pkg = await read(path);
  if (pkg.version !== root.version || pkg.packageManager !== root.packageManager) {
    throw new Error('Package version or pnpm pin disagrees in ' + path);
  }
}
if (!(await readFile('CHANGELOG.md','utf8')).split(/\r?\n/u).includes('## ' + root.version)) {
  throw new Error('Add release notes to CHANGELOG.md.');
}
const stores = mobileStores(process.env.MOBILE_STORES, root.version, process.env.CHANNEL);
console.log(stores?.version ?? root.version);
JS
)
case "$channel" in
  nightly)
    if [[ $GITHUB_EVENT_NAME == schedule ]]; then
      releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
        --jq '.[] | select(.draft == false) | .tag_name')
      last=$(awk '/^v[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]+\.[0-9]+$/ {print; exit}' <<<"$releases")
      if [[ -n $last ]]; then
        previous=$(gh api "repos/$GITHUB_REPOSITORY/commits/$last" --jq .sha)
        if [[ $previous == "$GITHUB_SHA" ]]; then
          echo 'No new commits since the previous nightly.'
          echo 'build=false' >> "$GITHUB_OUTPUT"
          exit 0
        fi
      fi
    fi
    if [[ $version != *-nightly.* ]]; then
      version="$version-nightly.$(date -u +%Y%m%d%H%M).$GITHUB_RUN_NUMBER"
    fi
    tag="v$version" ;;
  stable) tag="v$version" ;;
  *) echo 'Choose nightly or stable.' >&2; exit 2 ;;
esac
RELEASE_TAG=$tag bash scripts/ci/check-release-target.sh
printf 'build=true\nversion=%s\ntag=%s\nchannel=%s\n' "$version" "$tag" "$channel" >> "$GITHUB_OUTPUT"
