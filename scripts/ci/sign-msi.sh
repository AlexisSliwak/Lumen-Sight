#!/usr/bin/env bash
# Keep the passphrase in the environment and the temporary signing file on
# this job's ephemeral Windows runner. No certificate goes into artifacts.
set -euo pipefail
umask 077
: "${SIGNING_CERTIFICATE_BASE64:?Missing Windows signing certificate}"
: "${SIGNING_CERTIFICATE_PASSWORD:?Missing Windows signing password}"
installer=${INSTALLER:?Set the exact CPack installer path}
test -f "$installer"
[[ "$installer" = /* ]] || installer="$PWD/$installer"
tools='/c/Program Files (x86)/Windows Kits/10/bin'
signer=$(find "$tools" -wholename '*/x64/signtool.exe' -print | sort -V | tail -n 1)
test -f "$signer"
key=$(mktemp -d)
trap 'rm -f -- "$key/signing.pfx"; rmdir "$key"' EXIT
printf '%s' "$SIGNING_CERTIFICATE_BASE64" | base64 -d |
  openssl pkcs12 -nodes -passin env:SIGNING_CERTIFICATE_PASSWORD |
  openssl pkcs12 -export -out "$key/signing.pfx" -passout pass:
unset SIGNING_CERTIFICATE_BASE64 SIGNING_CERTIFICATE_PASSWORD
export MSYS2_ARG_CONV_EXCL='*'
"$signer" sign /fd SHA256 /td SHA256 /tr http://timestamp.digicert.com \
  /f "$(cygpath -aw "$key/signing.pfx")" /p '' "$(cygpath -aw "$installer")"
"$signer" verify /pa "$(cygpath -aw "$installer")"
