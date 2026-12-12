#!/usr/bin/env bash
# Exercise the real Bash launcher and CMake argument handling without downloads.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
scratch=$(mktemp -d /tmp/lumensight-activation.XXXXXXXX)
# macOS exposes /tmp through a link. Match CMake's physical source path.
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" XDG_CACHE_HOME="$scratch/cache" TMPDIR="$scratch/tmp"
mkdir -p "$HOME" "$TMPDIR" "$scratch/tools"
export PATH="$scratch/tools:$PATH"
pin=$(bash scripts/vcpkg-revision.sh)
export pin

# Git Bash may lack the environment supplied by a GitHub runner.
(
  unset RUNNER_ARCH PROCESSOR_ARCHITEW6432 PROCESSOR_ARCHITECTURE
  mkdir "$scratch/arch"
  export PATH="$scratch/arch:$PATH"
  cat >"$scratch/arch/uname" <<'UNAME'
#!/usr/bin/env bash
[[ $1 == -m ]] && echo "$TEST_CPU"
UNAME
  chmod +x "$scratch/arch/uname"
  detect_arch() { bash scripts/windows-arch.sh; }
  [[ $(TEST_CPU=x86_64 detect_arch) == x64 ]]
  [[ $(TEST_CPU=aarch64 detect_arch) == arm64 ]]
  [[ $(PROCESSOR_ARCHITECTURE=AMD64 detect_arch) == x64 ]]
  [[ $(PROCESSOR_ARCHITEW6432=ARM64 PROCESSOR_ARCHITECTURE=AMD64 detect_arch) == arm64 ]]
  [[ $(RUNNER_ARCH=X64 PROCESSOR_ARCHITECTURE=ARM64 detect_arch) == x64 ]]
  if TEST_CPU=i686 detect_arch 2>/dev/null; then
    echo 'Unexpected support for 32-bit Windows.' >&2
    exit 1
  fi
)
echo 'Windows host selection passed native, emulated and runner checks.'

# A cached image-only configuration must never silently discard the test
# catalog, the installers or a requested renderer on a later configure.
controller=(-S . -B "$scratch/controller" -DLUMEN_EDGE_TOOLS_ONLY=ON
  -DBUILD_TESTING=OFF -DLUMEN_ENABLE_PACKAGING=OFF -DLUMEN_BUILD_GRAPHICAL_EDITOR=OFF
  -DLUMEN_REQUIRE_GRAPHICAL_EDITOR=OFF -DLUMEN_REQUIRE_VULKAN_EDITOR=OFF)
cmake "${controller[@]}" >"$scratch/controller.log"
for flag in BUILD_TESTING LUMEN_ENABLE_PACKAGING LUMEN_BUILD_GRAPHICAL_EDITOR \
            LUMEN_REQUIRE_GRAPHICAL_EDITOR LUMEN_REQUIRE_VULKAN_EDITOR; do
  if cmake "${controller[@]}" "-D$flag=ON" >"$scratch/controller.log" 2>&1 ||
     ! grep -Fq 'LUMEN_EDGE_TOOLS_ONLY requires' "$scratch/controller.log"; then
    cat "$scratch/controller.log" >&2
    echo "Expected the controller build to reject $flag" >&2
    exit 1
  fi
done
echo 'Controller configuration rejects conflicting verification and packaging options.'

# Only the package managers are stand-ins. Refuse any attempt to fetch.
cat >"$scratch/tools/git" <<'GIT'
#!/usr/bin/env bash
case "${3:-}" in
  status) exit 0 ;;
  rev-parse) echo "$pin" ;;
  *) exit 1 ;;
esac
GIT
printf '#!/usr/bin/env bash\nexit 0\n' >"$scratch/tools/pnpm"
chmod +x "$scratch"/tools/{git,pnpm}

prepare_checkout() {
  local root=$1 deps=$1/build/deps/vcpkg
  mkdir -p "$root/scripts" "$deps/.git" "$deps/scripts/buildsystems"
  cp scripts/activate.sh scripts/vcpkg-revision.sh scripts/windows-arch.sh "$root/scripts/"
  cp vcpkg.json "$root/"
  cp "$scratch/tools/pnpm" "$deps/vcpkg"
  : >"$deps/scripts/buildsystems/vcpkg.cmake"
  cat >"$root/CMakeLists.txt" <<'CMAKE'
cmake_minimum_required(VERSION 3.22)
project(Checkpoint NONE)
add_custom_target(lumen_ready)
file(APPEND "${CMAKE_BINARY_DIR}/runs" "+")
if(DEFINED VCPKG_INSTALLED_DIR)
  get_filename_component(root "${VCPKG_INSTALLED_DIR}" DIRECTORY)
  if(root MATCHES "[ ;]" OR NOT VCPKG_INSTALL_OPTIONS STREQUAL "--x-buildtrees-root=${root}/buildtrees;--x-packages-root=${root}/packages")
    message(FATAL_ERROR "Unsafe dependency paths")
  endif()
  file(WRITE "${VCPKG_INSTALLED_DIR}/vcpkg/status" "installed")
  file(WRITE "${CMAKE_BINARY_DIR}/workspace" "${root}")
endif()
CMAKE
}

activate_checkout() {
  if ! bash "$1/scripts/activate.sh" --build-only --configuration "$2" >"$scratch/run.log" 2>&1; then
    cat "$scratch/run.log" >&2
    exit 1
  fi
}

repo="$scratch/Light Engine"
prepare_checkout "$repo"
# Native verification must not invoke any package builds. Full build-only
# activation must still restore and build all three desktop components.
export LUMEN_PNPM_TRACE="$scratch/pnpm.log"
cat >"$scratch/tools/pnpm" <<'PACKAGE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LUMEN_PNPM_TRACE"
PACKAGE
bash "$repo/scripts/activate.sh" --native-only --configuration Debug >"$scratch/run.log"
[[ ! -e "$LUMEN_PNPM_TRACE" && -s $repo/build/managed/debug/runs ]]
activate_checkout "$repo" Debug
for component in "$repo" "$repo/desktop" "$repo/guide-site"; do
  [[ $(grep -Fxc -- "--dir $component install --frozen-lockfile" "$LUMEN_PNPM_TRACE") == 1 ]]
  [[ $(grep -Fxc -- "--dir $component run build" "$LUMEN_PNPM_TRACE") == 1 ]]
done
debug="$repo/build/managed/debug"
workspace=$(cat "$debug/workspace")
[[ $workspace == "$XDG_CACHE_HOME/"* && -O $workspace && ! -L $workspace ]]
activate_checkout "$repo" Debug
[[ $(cat "$debug/runs") == + ]]
unlink "$workspace/installed/vcpkg/status"
activate_checkout "$repo" Debug
[[ $(cat "$debug/runs") == ++ && -s $workspace/installed/vcpkg/status ]]
activate_checkout "$repo" Release
[[ $(cat "$repo/build/managed/release/workspace") != "$workspace" ]]
# An existing link must never redirect another checkout's build.
mv "$workspace" "$workspace.original"
ln -s "$scratch" "$workspace"
activate_checkout "$repo" Debug
[[ $(cat "$debug/workspace") == "$HOME/.cache/"* && ! -e $scratch/installed ]]
unlink "$workspace"
mv "$workspace.original" "$workspace"
activate_checkout "$repo" Debug
[[ $(cat "$debug/workspace") == "$workspace" ]]
export XDG_CACHE_HOME="$scratch/cache with spaces"
activate_checkout "$repo" Debug
[[ $(cat "$debug/workspace") == "$HOME/.cache/"* && $(cat "$debug/runs") == +++++ ]]
prepare_checkout "$scratch/plain"
activate_checkout "$scratch/plain" Debug
[[ ! -e $scratch/plain/build/managed/debug/workspace ]]
echo 'Source activation passed spaced paths, cache reuse, recovery and configuration isolation.'
