#!/usr/bin/env bash
# Called by CI and release jobs from the repository root after checkout of the pin.
set -euo pipefail
mode=${1:?Expected test or package}
mkdir -p .vcpkg-cache
export VCPKG_DISABLE_METRICS=1
args=(-S . -DBUILD_TESTING=ON -DLUMEN_WARNINGS_AS_ERRORS=ON
      -DLUMEN_BUILD_GRAPHICAL_EDITOR=ON -DLUMEN_REQUIRE_GRAPHICAL_EDITOR=ON
      -DLUMEN_REQUIRE_VULKAN_EDITOR=ON)
if [[ ${RUNNER_OS:-} == Windows ]]; then
  bash scripts/bootstrap-windows.sh .vcpkg
  args+=(-A "${CMAKE_ARCH:-x64}")
  root=$(cygpath -am "$PWD")
else
  .vcpkg/bootstrap-vcpkg.sh -disableMetrics
  args+=(-G Ninja)
  root=$PWD
fi
export VCPKG_ROOT="$root/.vcpkg"
export VCPKG_BINARY_SOURCES="clear;files,$root/.vcpkg-cache,readwrite"
args+=("-DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake")
case "$mode" in
  test) args+=(-B build -DCMAKE_BUILD_TYPE=Debug) ;;
  package)
    args+=(-B build-package -DCMAKE_BUILD_TYPE=Release -DLUMEN_ENABLE_PACKAGING=ON
           "-DLUMEN_NODE_RUNTIME_DIR=$root/.runtime/node")
    if [[ -n ${LUMEN_RELEASE_VERSION:-} ]]; then
      args+=("-DLUMEN_RELEASE_VERSION=$LUMEN_RELEASE_VERSION")
    fi
    if [[ ${RUNNER_OS:-} == macOS && ${SIGN_PACKAGES:-false} == true ]]; then
      args+=("-DLUMEN_APPLE_INSTALLER_IDENTITY=${APPLE_INSTALLER_IDENTITY:?Missing installer identity}")
    fi
    ;;
  *) echo 'Expected test or package.' >&2; exit 2 ;;
esac
cmake "${args[@]}"
