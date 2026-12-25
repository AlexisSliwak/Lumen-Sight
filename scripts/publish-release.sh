#!/usr/bin/env bash
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}" "${LUMEN_RELEASE_VERSION:?}" "${RELEASE_CHANNEL:?}"
RELEASE_TAG="v$LUMEN_RELEASE_VERSION"
[[ $GITHUB_REF == "refs/heads/$DEFAULT_BRANCH" && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $(gh api "repos/$GITHUB_REPOSITORY/commits/$DEFAULT_BRANCH" --jq .sha) == "$GITHUB_SHA" ]]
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
