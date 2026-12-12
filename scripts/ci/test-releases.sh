#!/usr/bin/env bash
# Exercise the Linux publisher with a disposable CLI double. No GitHub credentials,
# Git remotes, package registries or repository metadata are needed.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
root=$PWD
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
mkdir -p scripts/ci bin downloads/desktop
cp "$root/scripts/release.mjs" scripts/
cp "$root"/scripts/ci/{plan-release,check-release-target,publish-release,package-mobile-source}.sh scripts/ci/
for dir in . desktop edge mobile guide-site cloud-worker; do
  mkdir -p "$dir"
  echo '{"version":"1.0.0","packageManager":"pnpm@11.5.1"}' > "$dir/package.json"
done
mkdir -p mobile/src shared docs
for file in mobile/src/App.tsx mobile/pnpm-lock.yaml shared/{account,preferences,releases,wire}.ts docs/mobile.md; do
  echo 'fixture' > "$file"
done
printf '## 1.0.0\n\n- Test release\n' > CHANGELOG.md
cat > bin/git <<'GIT'
#!/usr/bin/env bash
if [[ "$*" == "archive --format=tar $GITHUB_SHA -- mobile shared docs/mobile.md" ]]; then
  exec tar -cf - mobile shared docs/mobile.md
fi
[[ "$*" == "rev-parse HEAD" ]] || exit 1
echo "$GITHUB_SHA"
GIT
cat > bin/gh <<'GH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  api*'/commits/main '*) if [[ -f uploaded.json ]]; then echo "${AFTER_UPLOAD:-$GITHUB_SHA}"; else echo "${TIP:-$GITHUB_SHA}"; fi ;;
  api*'/commits/'*) echo "${TIP:-$GITHUB_SHA}" ;;
  api*'/git/matching-refs/'*) echo "${EXISTING_TAG:-}" ;;
  api*'/releases?'*'and .draft)'*)
    node --input-type=module <<'JS'
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
const assets = [];
for (const name of await readdir('publish')) {
  const hash = createHash('sha256').update(await readFile('publish/'+name)).digest('hex');
  assets.push({name,state:'uploaded',digest:'sha256:'+(process.env.BAD_UPLOAD ? '' : hash)});
}
console.log(JSON.stringify({draft:true,target_commitish:process.env.GITHUB_SHA,assets}));
JS
    ;;
  api*'/releases?'*) echo "${EXISTING_RELEASE:-}" ;;
  'api --method POST '*'/git/refs '*) [[ "$*" == *"ref=refs/tags/$RELEASE_TAG -f sha=$GITHUB_SHA"* ]] ;;
  'release create '*) [[ "$*" == *'--verify-tag'*'--draft'*'publish/SHA256SUMS'* ]] ;;
  'release edit '*) echo "$*" > published ;;
  'release view '*) echo 'verified' ;;
  *) echo 'Unexpected release operation' >&2; exit 1 ;;
esac
GH
chmod +x bin/gh bin/git
export PATH="$temp/bin:$PATH" GITHUB_REPOSITORY=fixture/lumensight DEFAULT_BRANCH=main
export GITHUB_SHA=0000000000000000000000000000000000000001 GITHUB_REF=refs/heads/main
export GITHUB_OUTPUT="$temp/output" GITHUB_STEP_SUMMARY="$temp/summary" GITHUB_RUN_NUMBER=37
export GITHUB_EVENT_NAME=workflow_dispatch CHANNEL=stable
unset GH_TOKEN GITHUB_TOKEN TIP EXISTING_TAG EXISTING_RELEASE BAD_UPLOAD AFTER_UPLOAD
plan() { bash scripts/ci/plan-release.sh > plan.log 2>&1; }
plan
grep -Fxq tag=v1.0.0 output
if TIP=different plan || EXISTING_TAG=refs/tags/v1.0.0 plan || EXISTING_RELEASE=v1.0.0 plan ||
    GITHUB_REF=refs/heads/other plan || CHANNEL=custom plan; then
  echo 'Release guard accepted a stale or invalid target.' >&2
  exit 1
fi
export CHANNEL=nightly
GITHUB_EVENT_NAME=schedule EXISTING_RELEASE=v1.0.0-nightly.202601010000.36 plan
grep -Fxq build=false output
: > output
plan
grep -Eq '^tag=v1\.0\.0-nightly\.[0-9]{12}\.37$' output
export RELEASE_CHANNEL=$CHANNEL RELEASE_TAG
RELEASE_TAG=$(sed -n 's/^tag=//p' output)
for arch in arm64 x64; do
  for system in linux darwin win32; do
    suffix=zip
    if [[ $system == linux ]]; then suffix=tar.gz; fi
    printf '%s\n' "$system-$arch" > "downloads/desktop/LumenSight-Desktop-${RELEASE_TAG#v}-$system-$arch.$suffix"
  done
done
if BAD_UPLOAD=1 bash scripts/ci/publish-release.sh > rejected.log 2>&1 || [[ -f published ]]; then
  echo 'Incomplete draft passed the release gate.' >&2
  exit 1
fi
grep -q 'Uploaded file did not verify' rejected.log
mv publish corrupt
mv uploaded.json corrupt.json
if AFTER_UPLOAD=different bash scripts/ci/publish-release.sh > moved.log 2>&1 || [[ -f published ]]; then
  echo 'Publication continued after the branch changed during an upload.' >&2
  exit 1
fi
grep -q 'default branch changed during upload' moved.log
mv publish rejected
mv uploaded.json rejected.json
bash scripts/ci/publish-release.sh
grep -Fq -- '--draft=false --prerelease --latest=false' published
grep -Fxq verified summary
phone="publish/LumenSight-Mobile-${RELEASE_TAG#v}-source.tar.gz"
tar -xOf "$phone" mobile/package.json | grep -Fq "${RELEASE_TAG#v}"
tar -xOf "$phone" shared/releases.ts | grep -Fq fixture
grep -Fq "  ${phone#publish/}" publish/SHA256SUMS
echo 'Release guard, unchanged nightly, draft verification and channel checks passed.'
