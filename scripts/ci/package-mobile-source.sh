#!/usr/bin/env bash
# Linux publisher only. Build from the reviewed commit, never the caller's mobile build folder.
set -euo pipefail
: "${GITHUB_SHA:?}" "${RELEASE_TAG:?}"
[[ $GITHUB_SHA =~ ^[a-f0-9]{40}$ && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
version=$(node --input-type=module <<'JS'
import {readFile} from 'node:fs/promises';
import {releaseVersion} from './scripts/release.mjs';
const {version} = JSON.parse(await readFile('package.json','utf8'));
console.log(releaseVersion(version, process.env.RELEASE_TAG).version);
JS
)
name="LumenSight-Mobile-$version-source.tar.gz"
output="${1:?Choose an existing output directory}/$name"
[[ -d $1 && ! -e $output && ! -L $output ]]
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
files=(mobile shared docs/mobile.md scripts/ci/test-ios-launcher.sh)
git archive --format=tar "$GITHUB_SHA" -- "${files[@]}" | tar -C "$temp" -xf -
node --input-type=module - "$temp/mobile/package.json" "$version" <<'JS'
import {readFile, writeFile} from 'node:fs/promises';
const [, , file, version] = process.argv;
const pkg = JSON.parse(await readFile(file, 'utf8'));
if (pkg.version !== version.split('-')[0]) throw new Error('Mobile and desktop base versions differ.');
pkg.version = version;
await writeFile(file, JSON.stringify(pkg, null, 2) + '\n');
JS
for file in mobile/src/App.tsx mobile/pnpm-lock.yaml shared/{account,activation,camera-health,contracts,light-overrides,light-selection,live-status,occupancy,preferences,releases,wire}.ts docs/mobile.md scripts/ci/test-ios-launcher.sh; do
  [[ -s $temp/$file ]]
done
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$temp" -czf "$output" "${files[@]}"
