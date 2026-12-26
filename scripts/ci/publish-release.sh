#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}" "${RELEASE_TAG:?}" "${RELEASE_CHANNEL:?}"
[[ $GITHUB_REF == "refs/heads/$DEFAULT_BRANCH" && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
mobile=$(mktemp -d)
trap 'rm -rf -- "$mobile"' EXIT
bash scripts/ci/package-mobile-source.sh "$mobile"
MOBILE_SOURCE_DIR="$mobile" node --input-type=module <<'JS'
import {readFile, writeFile} from 'node:fs/promises';
import {androidRelease,collectAssets,mobileStores,releaseVersion,studioDownloads} from './scripts/release.mjs';
import {androidMarker,androidPackageName,formatMarker} from './shared/releases.ts';
const {version:base} = JSON.parse(await readFile('package.json','utf8'));
const {tag,nightly} = releaseVersion(base,process.env.RELEASE_TAG);
if ((nightly ? 'nightly' : 'stable') !== process.env.RELEASE_CHANNEL) throw new Error('Channel mismatch.');
const stores = mobileStores(process.env.MOBILE_STORES,base,process.env.RELEASE_CHANNEL);
if (stores && 'v'+stores.version !== tag) throw new Error('The store version does not match this release.');
const android = androidRelease(process.env.GITHUB_RUN_NUMBER,process.env.LUMEN_ANDROID_CERT_SHA256);
await collectAssets({base,tag,android,input:'downloads',output:'publish',sha:process.env.GITHUB_SHA,mobile:process.env.MOBILE_SOURCE_DIR});
const changes = (await readFile('CHANGELOG.md','utf8')).replace(/\r\n/gu,'\n').split('## ' + base + '\n')[1]?.split('\n## ')[0]?.trim();
if (!changes) throw new Error('Release notes are missing.');
const source = 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/blob/' + process.env.GITHUB_SHA;
const download = 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/releases/download/' + tag + '/';
const notes = [
  nightly ? 'Nightly preview uses a separate desktop profile. Use a test property and leave automation in Shadow.'
          : 'Install the full LumenSight studio, including the editor and offline guide.',
  studioDownloads(process.env.GITHUB_REPOSITORY,tag),
  'Verify the installer against SHA256SUMS before opening it. Use DEB on Ubuntu or Debian and RPM on Fedora. Linux needs a desktop keyring with secret-tool. Builds may be unsigned or ad hoc signed. Keep OS protections enabled.',
  '[Save the offline operator guide](' + download + 'LumenSight-' + tag.slice(1) + '-guide.html). Open the HTML file in your browser. Export your progress before switching copies.',
  '<!-- lumensight-guide-data 1 -->',
  'The desktop ZIP and tar.gz files are optional portable copies. For the standalone editor without Studio, use the following packages.',
  studioDownloads(process.env.GITHUB_REPOSITORY,tag,true),
  '<!-- lumensight-desktop-data 1 -->',
  ...(stores?.android ? ['[Google Play' + (nightly ? ' testing' : '') + '](' + stores.android + ')'] : []),
  ...(stores?.ios ? ['[' + (nightly ? 'TestFlight' : 'App Store') + '](' + stores.ios + ')'] : []),
  ...(stores ? ['<!-- lumensight-stores ' + JSON.stringify(stores) + ' -->'] : []),
  ...(android ? ['[Install on Android (ARM64 and x86-64)](https://github.com/' + process.env.GITHUB_REPOSITORY +
    '/releases/download/' + tag + '/' + androidPackageName(tag.slice(1)) + '). Verify the APK checksum. Android verifies the signing key on updates.'] : []),
  'The LumenSight-Mobile source archive includes the channel-specific phone client. Follow docs/mobile.md to build for Android or iOS. Test keys and test APKs are excluded.',
  'Follow the [installation and checksum instructions](' + source + '/docs/releases.md#install-and-verify). Existing deployments must complete the [coordinator upgrade](' + source + '/docs/deployment.md#coordinator-upgrades) before starting the new services.',
  'Container images use ' + tag + ' on ghcr.io/' + process.env.GITHUB_REPOSITORY.split('/')[0].toLowerCase() + ' for lumensight-server, lumensight-edge and lumensight-worker. Private packages require registry access.',
  'Built from ' + process.env.GITHUB_SHA + '.',
  formatMarker, ...(android ? [androidMarker(android)] : []), '## Changes', changes,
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
