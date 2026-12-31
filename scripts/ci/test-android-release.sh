#!/usr/bin/env bash
# Exercise Hermes and native packaging on a disposable Linux checkout.
set -euo pipefail
cd -- "$(dirname -- "$0")/../../mobile/android"
apk=app/build/outputs/apk/release/app-release.apk
if [[ -e "$apk" || -L "$apk" ]]; then
  echo "Refusing to replace an existing release APK. Use a clean checkout." >&2
  exit 1
fi

umask 077
private=$(mktemp -d)
trap 'rm -f -- "$apk"; rm -rf -- "$private"' EXIT
export LUMEN_ANDROID_KEYSTORE_PATH="$private/test.p12" LUMEN_ANDROID_KEY_ALIAS=packaging-test
LUMEN_ANDROID_KEYSTORE_PASSWORD=$(openssl rand -hex 32)
export LUMEN_ANDROID_KEYSTORE_PASSWORD LUMEN_ANDROID_KEY_PASSWORD="$LUMEN_ANDROID_KEYSTORE_PASSWORD"
keytool -genkeypair -noprompt -keyalg RSA -keysize 3072 -validity 2 \
  -dname 'CN=LumenSight Ephemeral Packaging Test' -alias "$LUMEN_ANDROID_KEY_ALIAS" \
  -storetype PKCS12 -keystore "$LUMEN_ANDROID_KEYSTORE_PATH" \
  -storepass:env LUMEN_ANDROID_KEYSTORE_PASSWORD -keypass:env LUMEN_ANDROID_KEY_PASSWORD
./gradlew --no-daemon :app:assembleRelease

# Neither build may write the ephemeral APK into the release artifact directory.
(
  unset LUMEN_ANDROID_KEYSTORE_PATH LUMEN_ANDROID_KEYSTORE_PASSWORD LUMEN_ANDROID_KEY_ALIAS LUMEN_ANDROID_KEY_PASSWORD
  bash ../../scripts/ci/verify-android-release.sh "$PWD/$apk"
)
rm -f -- "$apk"
LUMEN_ANDROID_CERT_SHA256=$(keytool -exportcert -alias "$LUMEN_ANDROID_KEY_ALIAS" \
  -keystore "$LUMEN_ANDROID_KEYSTORE_PATH" -storepass:env LUMEN_ANDROID_KEYSTORE_PASSWORD |
  sha256sum | cut -d' ' -f1)
LUMEN_ANDROID_KEYSTORE_BASE64=$(base64 -w0 "$LUMEN_ANDROID_KEYSTORE_PATH")
export LUMEN_ANDROID_CERT_SHA256 LUMEN_ANDROID_KEYSTORE_BASE64
version=$(node -p 'require("../package.json").version')
RELEASE_TAG="v$version-nightly.200001010000.1" GITHUB_RUN_NUMBER=1 \
  bash ../../scripts/ci/package-android.sh --verify-only
