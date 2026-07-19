#!/usr/bin/env sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
CONFIGURATION=${LUMEN_CONFIGURATION:-Debug}
ACCEPT_DOWNLOADS=${LUMEN_ACCEPT_DOWNLOADS:-0}
BUILD_ONLY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --configuration) CONFIGURATION=$2; shift 2 ;;
    --accept-downloads) ACCEPT_DOWNLOADS=1; shift ;;
    --build-only) BUILD_ONLY=1; shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done

case "$CONFIGURATION" in
  Debug|Release) ;;
  *) printf '%s\n' "Configuration must be Debug or Release." >&2; exit 2 ;;
esac

LOWER_CONFIGURATION=$(printf '%s' "$CONFIGURATION" | tr '[:upper:]' '[:lower:]')
BUILD="$ROOT/build/managed/$LOWER_CONFIGURATION"
DEPS="$ROOT/build/deps"
VCPKG="$DEPS/vcpkg"
VCPKG_REVISION=0878b5224d4a4968940ee296a2e7fae2d3b62983

header() {
  printf '\n\033[38;5;173mLumenSight\033[0m  SOURCE DEVELOPMENT\n'
  printf '\033[2m%-12s %s\033[0m\n\n' "$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')" "$2"
}

confirm_download() {
  [ "$ACCEPT_DOWNLOADS" = 1 ] && return 0
  printf '%s\n' "$1"
  printf 'Continue? [Y/n] '
  read -r answer
  [ -z "$answer" ] || [ "$answer" = y ] || [ "$answer" = Y ] ||
    [ "$answer" = yes ] || [ "$answer" = YES ]
}

have_compiler() {
  command -v c++ >/dev/null 2>&1 ||
    command -v g++ >/dev/null 2>&1 ||
    command -v clang++ >/dev/null 2>&1
}

install_foundation() {
  missing=$1
  confirm_download "Lumen can install the missing foundational tools: $missing." ||
    { printf '%s\n' "Foundational tool setup was cancelled." >&2; exit 2; }
  if [ "$(uname -s)" = Darwin ]; then
    if ! xcode-select -p >/dev/null 2>&1; then
      xcode-select --install || true
      printf '%s\n' "Finish the Apple developer tools prompt, then run activation again."
      exit 2
    fi
    if command -v brew >/dev/null 2>&1; then
      brew install cmake ninja git
    else
      printf '%s\n' "Homebrew is needed for guided CMake setup: https://brew.sh/"
      exit 2
    fi
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update
    sudo apt-get install -y build-essential cmake ninja-build git curl zip unzip tar pkg-config \
      libasound2-dev libdbus-1-dev libdecor-0-dev libdrm-dev libegl1-mesa-dev \
      libgbm-dev libgl1-mesa-dev libibus-1.0-dev libpulse-dev libudev-dev \
      libwayland-dev libx11-dev libxcursor-dev libxext-dev libxfixes-dev \
      libxi-dev libxinerama-dev libxkbcommon-dev libxrandr-dev libxss-dev \
      libxtst-dev mesa-vulkan-drivers
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y gcc-c++ cmake ninja-build git curl zip unzip tar pkgconf-pkg-config \
      alsa-lib-devel dbus-devel libdecor-devel libdrm-devel mesa-libEGL-devel \
      mesa-libGL-devel libxkbcommon-devel libX11-devel libXcursor-devel \
      libXext-devel libXfixes-devel libXi-devel libXinerama-devel \
      libXrandr-devel libXScrnSaver-devel libXtst-devel wayland-devel
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --needed base-devel cmake ninja git curl zip unzip tar pkgconf \
      alsa-lib dbus libdecor libdrm mesa libxkbcommon libx11 libxcursor \
      libxext libxfixes libxi libxinerama libxrandr libxss libxtst wayland
  else
    printf '%s\n' "No supported package manager was found. Install Git, CMake, and a C++20 compiler, then retry." >&2
    exit 2
  fi
}

missing=
command -v git >/dev/null 2>&1 || missing="$missing Git"
command -v cmake >/dev/null 2>&1 || missing="$missing CMake"
have_compiler || missing="$missing C++-compiler"
[ -z "$missing" ] || install_foundation "$missing"

GENERATOR=
if command -v ninja >/dev/null 2>&1; then GENERATOR=Ninja; fi

configure_needed() {
  stamp=$1/.lumen-configured
  [ -f "$stamp" ] || return 0
  [ "$ROOT/CMakeLists.txt" -nt "$stamp" ] ||
    [ "$ROOT/CMakePresets.json" -nt "$stamp" ] ||
    [ "$ROOT/vcpkg.json" -nt "$stamp" ] ||
    [ "$ROOT/cmake/triplets/x64-mingw-lumen-dynamic.cmake" -nt "$stamp" ] ||
    [ "$ROOT/scripts/activate.sh" -nt "$stamp" ]
}

MARKER="$DEPS/.lumen-vcpkg-managed"
if [ ! -d "$VCPKG/.git" ]; then
  if [ -e "$VCPKG" ] && [ ! -f "$MARKER" ]; then
    printf '%s\n' "$VCPKG exists but is not owned by Lumen." >&2
    exit 2
  fi
  confirm_download "Lumen will download its pinned, repository-local vcpkg toolchain." ||
    { printf '%s\n' "Project dependency setup was cancelled." >&2; exit 2; }
  mkdir -p "$DEPS"
  git clone --filter=blob:none --depth 1 --no-checkout \
    https://github.com/microsoft/vcpkg.git "$VCPKG"
  git -C "$VCPKG" fetch --depth 1 origin "$VCPKG_REVISION"
  git -C "$VCPKG" checkout --detach "$VCPKG_REVISION"
  printf '%s\n' "Managed by LumenSight activation." > "$MARKER"
elif [ ! -f "$MARKER" ]; then
  EXISTING_REVISION=$(git -C "$VCPKG" rev-parse HEAD)
  if [ -n "$(git -C "$VCPKG" status --porcelain)" ] ||
     [ "$EXISTING_REVISION" != "$VCPKG_REVISION" ]; then
    printf '%s\n' "The unowned vcpkg checkout does not match the clean pinned toolchain." >&2
    exit 2
  fi
  printf '%s\n' "Managed by LumenSight activation." > "$MARKER"
fi

[ -z "$(git -C "$VCPKG" status --porcelain)" ] || {
  printf '%s\n' "The managed vcpkg checkout contains unexpected local changes." >&2
  exit 2
}
CURRENT_REVISION=$(git -C "$VCPKG" rev-parse HEAD)
if [ "$CURRENT_REVISION" != "$VCPKG_REVISION" ]; then
  confirm_download "The pinned vcpkg revision must be synchronized." ||
    { printf '%s\n' "vcpkg synchronization was cancelled." >&2; exit 2; }
  git -C "$VCPKG" fetch --depth 1 origin "$VCPKG_REVISION"
  git -C "$VCPKG" checkout --detach "$VCPKG_REVISION"
fi
[ -x "$VCPKG/vcpkg" ] || "$VCPKG/bootstrap-vcpkg.sh" -disableMetrics

BINARY_CACHE="$ROOT/build/cache/vcpkg"
mkdir -p "$BINARY_CACHE"
export VCPKG_ROOT="$VCPKG"
export VCPKG_DISABLE_METRICS=1
LOCAL_CACHE_SOURCE="files,$BINARY_CACHE,readwrite"
if [ -z "${VCPKG_BINARY_SOURCES:-}" ]; then
  export VCPKG_BINARY_SOURCES="clear;default,readwrite;$LOCAL_CACHE_SOURCE"
elif ! printf '%s' "$VCPKG_BINARY_SOURCES" | grep -F "$LOCAL_CACHE_SOURCE" >/dev/null; then
  export VCPKG_BINARY_SOURCES="$VCPKG_BINARY_SOURCES;$LOCAL_CACHE_SOURCE"
fi

printf '%s\n' \
  "Warning: activate.sh is a developer source-build helper. Installed Lumen packages never run CMake, vcpkg, or npm." >&2

header checking "Resolving the managed $CONFIGURATION native build"
if configure_needed "$BUILD"; then
  if [ -n "$GENERATOR" ]; then
    cmake -U '*_DIR' -U 'Vulkan_*' -U 'LUMEN_GLSLANG_VALIDATOR' \
      -S "$ROOT" -B "$BUILD" "-DCMAKE_BUILD_TYPE=$CONFIGURATION" \
      "-DCMAKE_TOOLCHAIN_FILE=$VCPKG/scripts/buildsystems/vcpkg.cmake" \
      -DLUMEN_BUILD_GRAPHICAL_EDITOR=ON \
      -DLUMEN_REQUIRE_GRAPHICAL_EDITOR=ON \
      -DLUMEN_REQUIRE_VULKAN_EDITOR=ON \
      -DBUILD_TESTING=ON -G "$GENERATOR"
  else
    cmake -U '*_DIR' -U 'Vulkan_*' -U 'LUMEN_GLSLANG_VALIDATOR' \
      -S "$ROOT" -B "$BUILD" "-DCMAKE_BUILD_TYPE=$CONFIGURATION" \
      "-DCMAKE_TOOLCHAIN_FILE=$VCPKG/scripts/buildsystems/vcpkg.cmake" \
      -DLUMEN_BUILD_GRAPHICAL_EDITOR=ON \
      -DLUMEN_REQUIRE_GRAPHICAL_EDITOR=ON \
      -DLUMEN_REQUIRE_VULKAN_EDITOR=ON \
      -DBUILD_TESTING=ON
  fi
  printf '%s\n' "Managed configuration completed successfully." \
    > "$BUILD/.lumen-configured"
else
  printf '%s\n' "Configuration and dependency manifest are current."
fi

header building "CMake will compile only work that is missing or stale"
cmake --build "$BUILD" --config "$CONFIGURATION" --target lumen_ready --parallel

command -v node >/dev/null 2>&1 ||
  { printf '%s\n' "Node.js 24 LTS or newer is required to develop the Lumen CLI." >&2; exit 2; }
NODE_MAJOR=$(node -p "Number(process.versions.node.split('.')[0])")
[ "$NODE_MAJOR" -ge 24 ] ||
  { printf '%s\n' "Node.js 24 LTS or newer is required to develop the Lumen CLI." >&2; exit 2; }
command -v npm >/dev/null 2>&1 ||
  { printf '%s\n' "npm is required to develop the Lumen CLI." >&2; exit 2; }

if [ ! -d "$ROOT/node_modules" ] ||
   [ ! -f "$ROOT/node_modules/.package-lock.json" ] ||
   [ "$ROOT/package-lock.json" -nt "$ROOT/node_modules/.package-lock.json" ]; then
  header installing "Restoring source-only CLI dependencies"
  npm ci --prefix "$ROOT"
fi
header building "Compiling the Commander and Ink development CLI"
npm run build --prefix "$ROOT"

if [ ! -d "$ROOT/guide-site/node_modules" ] ||
   [ ! -f "$ROOT/guide-site/node_modules/.package-lock.json" ] ||
   [ "$ROOT/guide-site/package-lock.json" -nt "$ROOT/guide-site/node_modules/.package-lock.json" ]; then
  header installing "Restoring source-only guide dependencies"
  npm ci --prefix "$ROOT/guide-site"
fi
header building "Preparing the packaged guide for the development CLI"
npm run build --prefix "$ROOT/guide-site"

export LUMEN_DEVELOPMENT=1
export LUMEN_RUNTIME_ROOT="$BUILD"
export LUMEN_NATIVE_ROOT="$BUILD"
export LUMEN_GUIDE_ROOT="$ROOT/guide-site/dist"

if [ "$BUILD_ONLY" = 1 ]; then
  header ready "Native tools and the development CLI are built"
  exit 0
fi

exec npm run dev --prefix "$ROOT" -- "$@"
