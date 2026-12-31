#!/usr/bin/env bash
# Package only on a disposable checkout. A missing or mismatched certificate
# stops this release, and the source and store builds remain independent.
set -euo pipefail
[[ $# == 0 || ( $# == 1 && $1 == --verify-only ) ]] || exit 2
cd -- "$(dirname -- "$0")/../.."
: "${RELEASE_TAG:?}" "${GITHUB_RUN_NUMBER:?}" "${LUMEN_ANDROID_CERT_SHA256:?}"
: "${LUMEN_ANDROID_KEYSTORE_BASE64:?}" "${LUMEN_ANDROID_KEYSTORE_PASSWORD:?}"
: "${LUMEN_ANDROID_KEY_ALIAS:?}" "${LUMEN_ANDROID_KEY_PASSWORD:?}"
umask 077
apk="$PWD/mobile/android/app/build/outputs/apk/release/app-release.apk"
[[ ! -e $apk && ! -L $apk ]] || { echo 'Use a clean Android build directory.' >&2; exit 1; }
private=$(mktemp -d)
cp mobile/package.json "$private/package.json"
trap 'cp "$private/package.json" mobile/package.json; rm -f -- "$apk"; rm -rf -- "$private"' EXIT
export LUMEN_ANDROID_KEYSTORE_PATH="$private/release.keystore"
printf '%s' "$LUMEN_ANDROID_KEYSTORE_BASE64" | base64 -d > "$LUMEN_ANDROID_KEYSTORE_PATH"
unset LUMEN_ANDROID_KEYSTORE_BASE64
name=$(node --input-type=module <<'JS'
import {readFile, writeFile} from 'node:fs/promises';
import {androidRelease, releaseVersion} from './scripts/release.mjs';
import {androidPackageName, dataFormats} from './shared/releases.ts';
const pkg = JSON.parse(await readFile('mobile/package.json','utf8'));
pkg.version = releaseVersion(pkg.version,process.env.RELEASE_TAG).version;
pkg.androidRelease = {...androidRelease(process.env.GITHUB_RUN_NUMBER, process.env.LUMEN_ANDROID_CERT_SHA256),
  mobileFormat: dataFormats.mobile};
await writeFile('mobile/package.json', JSON.stringify(pkg,null,2) + '\n');
console.log(androidPackageName(pkg.version));
JS
)
(cd mobile/android && LUMEN_DIRECT_APK=true bash gradlew --no-daemon :app:assembleRelease)
unset LUMEN_ANDROID_KEYSTORE_PATH LUMEN_ANDROID_KEYSTORE_PASSWORD LUMEN_ANDROID_KEY_ALIAS LUMEN_ANDROID_KEY_PASSWORD
bash scripts/ci/verify-android-release.sh "$apk"
[[ ${1:-} != --verify-only ]] || exit 0
mkdir -p outputs/android
[[ ! -e outputs/android/$name && ! -L outputs/android/$name ]]
cp "$apk" "outputs/android/$name"
