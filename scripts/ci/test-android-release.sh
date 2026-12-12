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

tools="${ANDROID_HOME:?Set ANDROID_HOME}/build-tools/37.0.0"
"$tools/apksigner" verify --verbose "$apk"
"$tools/zipalign" -c -P 16 4 "$apk"
unzip -q "$apk" assets/index.android.bundle 'lib/*/*.so' -d "$private"
test -s "$private/assets/index.android.bundle"
for abi in arm64-v8a x86_64; do
  test -s "$private/lib/$abi/libhermesvm.so"
  test -s "$private/lib/$abi/libreactnative.so"
done

# ZIP padding and ELF segment alignment are independent on 16 KiB devices.
for library in "$private"/lib/*/*.so; do
  alignments=$(readelf -lW "$library" | awk '$1 == "LOAD" {print $NF}')
  while read -r alignment; do
    if [[ ! $alignment =~ ^0x[0-9a-fA-F]+$ ]] || (( alignment < 16384 )); then
      echo "Invalid LOAD alignment in ${library#"$private/"} ($alignment)" >&2
      exit 1
    fi
  done <<< "$alignments"
done
echo 'Android release bundle, test signature and 16 KiB alignment verified.'
