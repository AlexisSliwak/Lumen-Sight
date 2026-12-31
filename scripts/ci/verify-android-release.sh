#!/usr/bin/env bash
# Verify the exact app and signing identity before upload. Keep signing material out of this process.
set -euo pipefail
apk=${1:?Expected the full path to a release APK}
cd -- "$(dirname -- "$0")/../../mobile"
umask 077
private=$(mktemp -d)
trap 'rm -rf -- "$private"' EXIT
tools="${ANDROID_HOME:?Set ANDROID_HOME}/build-tools/37.0.0"
"$tools/apksigner" verify --verbose --print-certs "$apk" > "$private/signature"
"$tools/aapt" dump badging "$apk" > "$private/badging"
read -r version code signer < <(node -p 'const p = require("./package.json"); [p.version,p.androidRelease.versionCode,p.androidRelease.signer].join(" ")')
if ! grep -Eq "^application: label='LumenSight' icon='[^']+'" "$private/badging"; then
  echo 'Android launcher identity or icon is missing.' >&2
  exit 1
fi
if ! grep -Fq "package: name='dev.lumensight.mobile' versionCode='$code' versionName='$version'" "$private/badging"; then
  echo "Android package identity does not match $version (build $code)." >&2
  exit 1
fi
if [[ -n $signer ]]; then
  grep -Fq "uses-permission: name='android.permission.REQUEST_INSTALL_PACKAGES'" "$private/badging" || {
    echo 'The signed direct APK is missing Android update support.' >&2
    exit 1
  }
elif grep -Fq 'android.permission.REQUEST_INSTALL_PACKAGES' "$private/badging"; then
  echo 'Source and store builds must leave update installation to their distributor.' >&2
  exit 1
fi
# apksigner labels certificates by signer or signing scheme depending on the SDK.
if [[ -n $signer ]] && { ! grep -Fxq 'Number of signers: 1' "$private/signature" ||
    [[ $(awk '/ certificate SHA-256 digest: / { print $NF }' "$private/signature" | sort -u) != "$signer" ]]; }; then
  echo 'Android package must be signed by the configured publisher alone.' >&2
  exit 1
fi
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
echo 'Android release bundle, version, signature and 16 KiB alignment verified.'
