#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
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
WINDOWS=0
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) WINDOWS=1 ;; esac

native_path() {
  if [[ $WINDOWS == 1 ]]; then cygpath -am "$1"; else printf '%s\n' "$1"; fi
}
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
  if [[ $WINDOWS == 1 ]]; then
    local vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe"
    if [[ -x $vswhere ]] && [[ -n $("$vswhere" -latest -products '*' \
        -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) ]]; then
      return 0
    fi
  fi
  command -v c++ >/dev/null 2>&1 ||
    command -v g++ >/dev/null 2>&1 ||
    command -v clang++ >/dev/null 2>&1
}

install_foundation() {
  missing=$1
  confirm_download "Lumen can install the missing foundational tools: $missing." ||
    { printf '%s\n' "Foundational tool setup was cancelled." >&2; exit 2; }
  if [[ $WINDOWS == 1 ]]; then
    command -v winget.exe >/dev/null || {
      echo 'Install Git, CMake and Visual Studio Build Tools with the C++ desktop workload.' >&2
      exit 2
    }
    if ! command -v git >/dev/null; then winget.exe install -e --id Git.Git; fi
    if ! command -v cmake >/dev/null; then winget.exe install -e --id Kitware.CMake; fi
    if ! have_compiler; then
      winget.exe install -e --id Microsoft.VisualStudio.2022.BuildTools \
        --override '--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
    fi
    echo 'Reopen Bash to use the installed build tools and run activation again.'
    exit 2
  elif [ "$(uname -s)" = Darwin ]; then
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
      autoconf autoconf-archive automake libtool libltdl-dev \
      libasound2-dev libdbus-1-dev libdecor-0-dev libdrm-dev libegl1-mesa-dev \
      libgbm-dev libgl1-mesa-dev libibus-1.0-dev libpulse-dev libudev-dev \
      libwayland-dev libx11-dev libxcursor-dev libxext-dev libxfixes-dev \
      libxi-dev libxinerama-dev libxkbcommon-dev libxrandr-dev libxss-dev \
      libxtst-dev mesa-vulkan-drivers libsecret-tools gnome-keyring dbus-x11 libgtk-3-0 libnss3 xvfb
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y gcc-c++ cmake ninja-build git curl zip unzip tar pkgconf-pkg-config \
      autoconf autoconf-archive automake libtool libtool-ltdl-devel \
      alsa-lib-devel dbus-devel libdecor-devel libdrm-devel mesa-libEGL-devel \
      mesa-libGL-devel libxkbcommon-devel libX11-devel libXcursor-devel \
      libXext-devel libXfixes-devel libXi-devel libXinerama-devel \
      libXrandr-devel libXScrnSaver-devel libXtst-devel wayland-devel \
      libsecret gtk3 nss gnome-keyring dbus-daemon xorg-x11-server-Xvfb
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --needed base-devel cmake ninja git curl zip unzip tar pkgconf \
      autoconf autoconf-archive automake libtool \
      alsa-lib dbus libdecor libdrm mesa libxkbcommon libx11 libxcursor \
      libxext libxfixes libxi libxinerama libxrandr libxss libxtst wayland \
      libsecret gtk3 nss gnome-keyring dbus xorg-server-xvfb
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

generator=()
if [[ $WINDOWS == 1 ]]; then
  if command -v mingw32-make >/dev/null && command -v g++ >/dev/null; then
    generator=(-G 'MinGW Makefiles' -DVCPKG_TARGET_TRIPLET=x64-mingw-lumen-dynamic)
  elif [[ ${PROCESSOR_ARCHITECTURE:-} == ARM64 ]]; then
    generator=(-A ARM64 -DVCPKG_TARGET_TRIPLET=arm64-windows)
  else
    generator=(-A x64 -DVCPKG_TARGET_TRIPLET=x64-windows)
  fi
elif command -v ninja >/dev/null; then
  generator=(-G Ninja)
fi

configure_needed() {
  stamp=$1/.lumen-configured
  [ -f "$1/CMakeCache.txt" ] || return 0
  [ -f "$stamp" ] || return 0
  [ "$ROOT/CMakeLists.txt" -nt "$stamp" ] ||
    [ "$ROOT/CMakePresets.json" -nt "$stamp" ] ||
    [ "$ROOT/vcpkg.json" -nt "$stamp" ] ||
    [ "$ROOT/cmake/triplets/x64-mingw-lumen-dynamic.cmake" -nt "$stamp" ] ||
    [ "$ROOT/scripts/activate.sh" -nt "$stamp" ]
}

# Generated CMake caches contain absolute paths. Keep the old build intact when
# a checkout moves, so no local build output is silently discarded.
if [ -f "$BUILD/CMakeCache.txt" ]; then
  OLD_SOURCE=$(sed -n 's/^CMAKE_HOME_DIRECTORY:INTERNAL=//p' "$BUILD/CMakeCache.txt")
  if [ -n "$OLD_SOURCE" ] && [ "$OLD_SOURCE" != "$(native_path "$ROOT")" ]; then
    [ ! -L "$BUILD" ] ||
      { printf '%s\n' "The managed build is a link; refusing to move it." >&2; exit 2; }
    BACKUP=$(mktemp -d "$BUILD.relocated.XXXXXX")
    mv "$BUILD" "$BACKUP/build"
    printf '%s\n' "Preserved the relocated build at $BACKUP/build. Configuring a fresh build."
  fi
fi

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
if [[ $WINDOWS == 1 ]]; then
  bash "$ROOT/scripts/bootstrap-windows.sh" "$VCPKG"
else
  [[ -x "$VCPKG/vcpkg" ]] || "$VCPKG/bootstrap-vcpkg.sh" -disableMetrics
fi

BINARY_CACHE="$ROOT/build/cache/vcpkg"
mkdir -p "$BINARY_CACHE"
VCPKG_ROOT="$(native_path "$VCPKG")"
export VCPKG_ROOT
export VCPKG_DISABLE_METRICS=1
LOCAL_CACHE_SOURCE="files,$(native_path "$BINARY_CACHE"),readwrite"
if [ -z "${VCPKG_BINARY_SOURCES:-}" ]; then
  export VCPKG_BINARY_SOURCES="clear;default,readwrite;$LOCAL_CACHE_SOURCE"
elif ! printf '%s' "$VCPKG_BINARY_SOURCES" | grep -F "$LOCAL_CACHE_SOURCE" >/dev/null; then
  export VCPKG_BINARY_SOURCES="$VCPKG_BINARY_SOURCES;$LOCAL_CACHE_SOURCE"
fi

printf '%s\n' \
  "Warning: activate.sh is a developer source-build helper. Installed Lumen packages never run CMake, vcpkg, or pnpm." >&2

configure_graphics() {
  cmake -U '*_DIR' -U 'Vulkan_*' -U 'LUMEN_GLSLANG_VALIDATOR' \
    -S "$ROOT" -B "$BUILD" "-DCMAKE_BUILD_TYPE=$CONFIGURATION" \
    "-DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake" \
    "-DVCPKG_OVERLAY_TRIPLETS=$(native_path "$ROOT/cmake/triplets")" \
    -DLUMEN_BUILD_GRAPHICAL_EDITOR=ON -DLUMEN_REQUIRE_GRAPHICAL_EDITOR=ON \
    -DLUMEN_REQUIRE_VULKAN_EDITOR=ON -DLUMEN_WARNINGS_AS_ERRORS=ON \
    -DBUILD_TESTING=ON "${generator[@]}"
}

header checking "Resolving the managed $CONFIGURATION native build"
if configure_needed "$BUILD"; then
  install_log="$BUILD/vcpkg-manifest-install.log"
  previous_log=
  if [ "$(uname -s)" = Linux ] && [ -f "$install_log" ]; then
    previous_log=$(stat -c '%i:%s:%y:%z' "$install_log")
  fi
  if ! configure_graphics; then
    # A cache hit can configure without any Autotools. Offer the dependency
    # repair only when this vcpkg invocation actually requests these macros.
    if [ "$(uname -s)" != Linux ] || [ ! -f "$install_log" ] ||
       [ "$(stat -c '%i:%s:%y:%z' "$install_log")" = "$previous_log" ] ||
       ! grep -Eq 'autoconf autoconf-archive automake libtoolize|depends on ltdl development files' "$install_log"; then
      exit 1
    fi
    install_foundation "Autotools, Autoconf Archive and libtool development macros"
    configure_graphics
  fi
  printf '%s\n' "Managed configuration completed successfully." \
    > "$BUILD/.lumen-configured"
else
  printf '%s\n' "Configuration and dependency manifest are current."
fi

header building "CMake will compile only work that is missing or stale"
cmake --build "$BUILD" --config "$CONFIGURATION" --target lumen_ready \
  --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"

command -v node >/dev/null 2>&1 ||
  { printf '%s\n' "Node.js 24 LTS or newer is required to develop the LumenSight desktop app." >&2; exit 2; }
NODE_MAJOR=$(node -p "Number(process.versions.node.split('.')[0])")
[ "$NODE_MAJOR" -ge 24 ] ||
  { printf '%s\n' "Node.js 24 LTS or newer is required to develop the LumenSight desktop app." >&2; exit 2; }
command -v pnpm >/dev/null 2>&1 ||
  { printf '%s\n' "pnpm 11 is required to develop the LumenSight desktop app." >&2; exit 2; }

header installing "Restoring desktop service dependencies"
pnpm --dir "$ROOT" install --frozen-lockfile
header building "Compiling the desktop services"
pnpm --dir "$ROOT" run build

header installing "Restoring Electron"
pnpm --dir "$ROOT/desktop" install --frozen-lockfile
pnpm --dir "$ROOT/desktop" run build

header installing "Restoring source-only guide dependencies"
pnpm --dir "$ROOT/guide-site" install --frozen-lockfile
header building "Preparing the packaged guide for the desktop application"
pnpm --dir "$ROOT/guide-site" run build

export LUMEN_DEVELOPMENT=1
LUMEN_RUNTIME_ROOT="$(native_path "$BUILD")"
LUMEN_NATIVE_ROOT=$LUMEN_RUNTIME_ROOT
LUMEN_GUIDE_ROOT="$(native_path "$ROOT/guide-site/dist")"
export LUMEN_RUNTIME_ROOT LUMEN_NATIVE_ROOT LUMEN_GUIDE_ROOT

if [ "$BUILD_ONLY" = 1 ]; then
  header ready "Native tools and the desktop application are built"
  exit 0
fi

exec pnpm --dir "$ROOT" run start -- "$@"
