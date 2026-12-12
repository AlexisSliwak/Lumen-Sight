#!/usr/bin/env bash
# Validate the release ref before pushing containers or reserving a Git tag.
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}" "${DEFAULT_BRANCH:?}" "${RELEASE_TAG:?}"
[[ $GITHUB_REF == "refs/heads/$DEFAULT_BRANCH" && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
[[ $RELEASE_TAG =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-nightly\.[0-9]{12}\.[1-9][0-9]*)?$ ]]
tip=$(gh api "repos/$GITHUB_REPOSITORY/commits/$DEFAULT_BRANCH" --jq .sha)
if [[ $tip != "$GITHUB_SHA" ]]; then
  echo 'The default branch moved while testing. Build the new revision.' >&2
  exit 1
fi
tags=$(gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$RELEASE_TAG" --jq '.[].ref')
releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" --jq '.[].tag_name')
if grep -Fqx "$RELEASE_TAG" <<< "$releases" || grep -Fqx "refs/tags/$RELEASE_TAG" <<< "$tags"; then
  echo "A tag or release already exists for $RELEASE_TAG. Inspect it before retrying." >&2
  exit 1
fi
