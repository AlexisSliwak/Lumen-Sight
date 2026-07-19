set(VCPKG_TARGET_ARCHITECTURE x64)
set(VCPKG_CRT_LINKAGE dynamic)
set(VCPKG_LIBRARY_LINKAGE dynamic)
set(VCPKG_ENV_PASSTHROUGH PATH)

set(VCPKG_CMAKE_SYSTEM_NAME MinGW)
set(VCPKG_POLICY_DLLS_WITHOUT_LIBS enabled)

# MinGW uses the same runtime for Debug and Release. The managed Debug project
# therefore needs only one dependency variant instead of compiling every port
# twice on its first activation.
set(VCPKG_BUILD_TYPE release)
