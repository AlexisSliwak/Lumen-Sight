#!/usr/bin/env bash
# Use the production packager for two disposable Nightlies. A release build
# must never collect these fixtures or change the version of its payload.
set -euo pipefail
kind=${1:?Expected deb, rpm, msi or pkg}
arch=${2:?Expected x64 or arm64}
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ||
   ( $(uname -s) == Linux && -e /.dockerenv && ( $kind == rpm || $kind == deb ) ) ]]
[[ -z ${LUMEN_RELEASE_TAG:-} && ${SIGN_PACKAGES:-false} != true ]]
[[ $arch == x64 || $arch == arm64 ]]
case "$kind" in
  rpm) generator=RPM ;;
  deb) generator=DEB ;;
  msi) generator=WIX ;;
  pkg) generator=productbuild ;;
  *) exit 2 ;;
esac
shopt -s nullglob
initial=(outputs/desktop/LumenSight-Desktop-*."$kind")
[[ ${#initial[@]} == 1 ]]
name=${initial[0]##*Desktop-}
base=${name%%-*}
[[ $base =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
mkdir outputs/upgrade
mv outputs/desktop outputs/upgrade/stable
for revision in 1 2; do
  export LUMEN_RELEASE_VERSION="$base-nightly.200001010000.$revision"
  export LUMEN_RELEASE_TAG="v$LUMEN_RELEASE_VERSION"
  if [[ $kind == rpm ]]; then
    # Use the exact Linux archives exercised on Ubuntu for this CPU.
    mkdir outputs/desktop
    tar -xzf "outputs/fixtures/LumenSight-Desktop-$LUMEN_RELEASE_VERSION-linux-$arch.tar.gz" -C outputs/desktop
  else
    pnpm --dir guide-site run build
    cmake -S . -B build-package "-DLUMEN_RELEASE_VERSION=$LUMEN_RELEASE_VERSION"
    cmake --build build-package --config Release --target lumen_editor_native --parallel 4
    pnpm run package:desktop
  fi
  cmake -S packaging/studio -B build-studio "-DLUMEN_ARCH=$arch"
  cpack --config build-studio/CPackConfig.cmake -C Release -G "$generator"
  mv outputs/desktop/LumenSight-Desktop-*."$kind" outputs/upgrade/
  if [[ $kind == deb ]]; then
    mkdir -p outputs/fixtures
    mv outputs/desktop/LumenSight-Desktop-*.tar.gz outputs/fixtures/
  fi
  # Only the scratch directory created for this revision is removed.
  rm -rf -- outputs/desktop
done
mv outputs/upgrade/stable outputs/desktop
