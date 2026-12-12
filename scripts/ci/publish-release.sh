#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}" "${RELEASE_TAG:?}" "${RELEASE_CHANNEL:?}"
[[ $GITHUB_REF == "refs/heads/$DEFAULT_BRANCH" && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
mobile=$(mktemp -d)
trap 'rm -rf -- "$mobile"' EXIT
bash scripts/ci/package-mobile-source.sh "$mobile"
MOBILE_SOURCE_DIR="$mobile" node --input-type=module <<'JS'
import {readFile, writeFile} from 'node:fs/promises';
import {collectAssets,releaseVersion} from './scripts/release.mjs';
const {version:base} = JSON.parse(await readFile('package.json','utf8'));
const {tag,nightly} = releaseVersion(base,process.env.RELEASE_TAG);
if ((nightly ? 'nightly' : 'stable') !== process.env.RELEASE_CHANNEL) throw new Error('Channel mismatch.');
await collectAssets({base,tag,input:'downloads',output:'publish',sha:process.env.GITHUB_SHA,mobile:process.env.MOBILE_SOURCE_DIR});
const changes = (await readFile('CHANGELOG.md','utf8')).split('## ' + base + '\n')[1]?.split('\n## ')[0]?.trim();
if (!changes) throw new Error('Release notes are missing.');
const source = 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/blob/' + process.env.GITHUB_SHA;
const notes = [
  nightly ? 'Nightly preview for testing. It has a separate desktop profile. Use a test property and leave automation in Shadow.'
          : 'Download a LumenSight-Desktop archive for the full studio. The MSI, PKG, DEB and RPM packages install the native editor separately.',
  'Choose your operating system and CPU. Verify the archive against SHA256SUMS, extract the entire folder, then open LumenSight. The desktop archives are unsigned or ad hoc signed. Linux needs a desktop keyring with secret-tool.',
  'The LumenSight-Mobile source archive includes the channel-specific phone client. Extract it and follow docs/mobile.md to build for Android or iOS. Test signing keys and APKs are excluded.',
  'Follow the [installation and checksum instructions](' + source + '/docs/releases.md#install-and-verify). Existing deployments must complete the [coordinator upgrade](' + source + '/docs/deployment.md#coordinator-upgrades) before starting the new services.',
  'Container images use ' + tag + ' on ghcr.io/' + process.env.GITHUB_REPOSITORY.split('/')[0].toLowerCase() + ' for lumensight-server, lumensight-edge and lumensight-worker. Private packages require registry access.',
  'Built from ' + process.env.GITHUB_SHA + '.',
  '## Changes', changes,
];
await writeFile('release-notes.md',notes.join('\n\n')+'\n');
JS
(cd publish && sha256sum --check --strict SHA256SUMS)
bash scripts/ci/check-release-target.sh
flags=(--latest)
title="LumenSight $RELEASE_TAG"
if [[ $RELEASE_CHANNEL == nightly ]]; then
  flags=(--prerelease --latest=false)
  title="LumenSight Nightly · $RELEASE_TAG"
fi
# No clobber, tag rewriting, or automatic deletion of a partial draft.
# Reserve a fresh tag atomically. An existing tag must never receive files from a different commit.
gh api --method POST "repos/$GITHUB_REPOSITORY/git/refs" \
  -f ref="refs/tags/$RELEASE_TAG" -f sha="$GITHUB_SHA" --silent
gh release create "$RELEASE_TAG" --verify-tag --target "$GITHUB_SHA" --draft \
  --title "$title" --notes-file release-notes.md publish/*
gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
  --jq ".[] | select(.tag_name == \"$RELEASE_TAG\" and .draft)" > uploaded.json
node --input-type=module <<'JS'
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile,readdir} from 'node:fs/promises';
const draft = JSON.parse(await readFile('uploaded.json','utf8'));
const files = await readdir('publish');
if (!draft.draft || draft.target_commitish !== process.env.GITHUB_SHA || draft.assets.length !== files.length) {
  throw new Error('Unexpected draft revision or number of uploaded files.');
}
for (const name of files) {
  const asset = draft.assets.find(file => file.name === name);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream('publish/' + name)) hash.update(chunk);
  if (!asset || asset.state !== 'uploaded' || asset.digest !== 'sha256:' + hash.digest('hex')) {
    throw new Error('Uploaded file did not verify. Check the draft asset ' + name);
  }
}
JS
[[ $(gh api "repos/$GITHUB_REPOSITORY/commits/$DEFAULT_BRANCH" --jq .sha) == "$GITHUB_SHA" ]] ||
  { echo 'The default branch changed during upload. Inspect the draft before publishing.' >&2; exit 1; }
[[ $(gh api "repos/$GITHUB_REPOSITORY/commits/$RELEASE_TAG" --jq .sha) == "$GITHUB_SHA" ]]
gh release edit "$RELEASE_TAG" --draft=false "${flags[@]}"
[[ $(gh api "repos/$GITHUB_REPOSITORY/commits/$RELEASE_TAG" --jq .sha) == "$GITHUB_SHA" ]]
gh release view "$RELEASE_TAG" --json url --jq .url >> "$GITHUB_STEP_SUMMARY"
