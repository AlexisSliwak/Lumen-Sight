include_guard(GLOBAL)

if(CMAKE_VERSION VERSION_LESS 3.31)
    message(FATAL_ERROR
        "Production packaging requires CMake 3.31 or newer.")
endif()
if(POLICY CMP0177)
    cmake_policy(SET CMP0177 NEW)
endif()

set(
    LUMEN_APPLE_INSTALLER_IDENTITY
    ""
    CACHE STRING
    "Optional Developer ID Installer identity used to sign a macOS package")
set(LUMEN_PRIVATE_NODE_VERSION "24.18.0")

set(LUMEN_DESKTOP_ENTRYPOINT "${CMAKE_CURRENT_SOURCE_DIR}/dist/cli/desktop-service.js")
set(LUMEN_DESKTOP_RUNTIME "${CMAKE_CURRENT_SOURCE_DIR}/outputs/desktop-runtime")
set(LUMEN_NODE_MODULES "${LUMEN_DESKTOP_RUNTIME}/node_modules")
set(LUMEN_GUIDE_DIST "${CMAKE_CURRENT_SOURCE_DIR}/guide-site/dist")

foreach(required_path IN ITEMS
        "${LUMEN_DESKTOP_ENTRYPOINT}"
        "${LUMEN_DESKTOP_RUNTIME}/package.json"
        "${LUMEN_NODE_MODULES}"
        "${LUMEN_GUIDE_DIST}"
        "${LUMEN_NODE_RUNTIME_DIR}")
    if(NOT EXISTS "${required_path}")
        message(FATAL_ERROR
            "Production packaging requires '${required_path}'. Build the desktop services "
            "and guide, run pnpm run stage:desktop, and provide "
            "LUMEN_NODE_RUNTIME_DIR before configuring with "
            "LUMEN_ENABLE_PACKAGING=ON.")
    endif()
endforeach()

if(WIN32)
    set(LUMEN_PRIVATE_NODE "${LUMEN_NODE_RUNTIME_DIR}/node.exe")
else()
    set(LUMEN_PRIVATE_NODE "${LUMEN_NODE_RUNTIME_DIR}/bin/node")
endif()
if(NOT EXISTS "${LUMEN_PRIVATE_NODE}")
    message(FATAL_ERROR
        "LUMEN_NODE_RUNTIME_DIR does not contain the expected private Node "
        "runtime: '${LUMEN_PRIVATE_NODE}'.")
endif()
execute_process(
    COMMAND "${LUMEN_PRIVATE_NODE}" --version
    RESULT_VARIABLE LUMEN_NODE_VERSION_RESULT
    OUTPUT_VARIABLE LUMEN_NODE_VERSION_OUTPUT
    ERROR_VARIABLE LUMEN_NODE_VERSION_ERROR
    OUTPUT_STRIP_TRAILING_WHITESPACE)
if(NOT LUMEN_NODE_VERSION_RESULT EQUAL 0
   OR NOT LUMEN_NODE_VERSION_OUTPUT STREQUAL
        "v${LUMEN_PRIVATE_NODE_VERSION}")
    message(FATAL_ERROR
        "Production packages require the pinned Node runtime "
        "${LUMEN_PRIVATE_NODE_VERSION}; '${LUMEN_PRIVATE_NODE}' reported "
        "'${LUMEN_NODE_VERSION_OUTPUT}' (${LUMEN_NODE_VERSION_ERROR}).")
endif()
set(LUMEN_NODE_LICENSE "")
foreach(candidate IN ITEMS
        "${LUMEN_NODE_RUNTIME_DIR}/LICENSE"
        "${LUMEN_NODE_RUNTIME_DIR}/LICENSE.txt")
    if(EXISTS "${candidate}")
        set(LUMEN_NODE_LICENSE "${candidate}")
        break()
    endif()
endforeach()
if(NOT LUMEN_NODE_LICENSE)
    message(FATAL_ERROR
        "LUMEN_NODE_RUNTIME_DIR must include the LICENSE from the pinned Node "
        "distribution.")
endif()

string(TOLOWER "${CMAKE_SYSTEM_PROCESSOR}" LUMEN_SYSTEM_PROCESSOR)
if(LUMEN_SYSTEM_PROCESSOR MATCHES "^(amd64|x86_64|x64)$")
    set(LUMEN_PACKAGE_ARCH "x64")
elseif(LUMEN_SYSTEM_PROCESSOR MATCHES "^(aarch64|arm64)$")
    set(LUMEN_PACKAGE_ARCH "arm64")
else()
    message(FATAL_ERROR
        "Production packages are supported only for x64 and arm64; CMake "
        "reported '${CMAKE_SYSTEM_PROCESSOR}'.")
endif()

if(WIN32)
    set(LUMEN_PACKAGE_PLATFORM "win32")
    set(LUMEN_APP_ROOT ".")
elseif(APPLE)
    set(LUMEN_PACKAGE_PLATFORM "darwin")
    set(LUMEN_APP_BUNDLE "LumenSight Editor.app")
    set(LUMEN_BUNDLE "Applications/${LUMEN_APP_BUNDLE}/Contents")
    set(LUMEN_APP_ROOT "${LUMEN_BUNDLE}/Resources")
else()
    set(LUMEN_PACKAGE_PLATFORM "linux")
    set(LUMEN_APP_ROOT "opt/lumensight")
endif()

set(LUMEN_APP_DESTINATION "${LUMEN_APP_ROOT}/app")
if(APPLE)
    set(LUMEN_NATIVE_DESTINATION "${LUMEN_BUNDLE}/MacOS")
else()
    set(LUMEN_NATIVE_DESTINATION "${LUMEN_APP_ROOT}/native")
endif()
set(LUMEN_GUIDE_DESTINATION "${LUMEN_APP_ROOT}/guide")
set(LUMEN_RESOURCE_DESTINATION "${LUMEN_APP_ROOT}/resources")
set(LUMEN_RUNTIME_DESTINATION "${LUMEN_APP_ROOT}/runtime")

# Simulators and the reconstruction adapter belong to development and the edge.
foreach(helper IN ITEMS lumen_session_dpapi lumen_session_keychain)
    if(TARGET ${helper})
        install(TARGETS ${helper} RUNTIME DESTINATION "${LUMEN_NATIVE_DESTINATION}" COMPONENT Runtime)
    endif()
endforeach()

if(NOT TARGET lumen_editor_native)
    message(FATAL_ERROR
        "Production packages require lumen_editor_native. Configure with "
        "LUMEN_BUILD_GRAPHICAL_EDITOR=ON and its SDL3/ImGui dependencies.")
endif()

if(APPLE)
    set_property(
        TARGET lumen_editor_native
        PROPERTY INSTALL_RPATH "@executable_path")
elseif(UNIX)
    set_property(
        TARGET lumen_editor_native
        PROPERTY INSTALL_RPATH "$ORIGIN")
endif()

install(
    TARGETS lumen_editor_native
    RUNTIME_DEPENDENCY_SET lumen_native_dependencies
    RUNTIME DESTINATION "${LUMEN_NATIVE_DESTINATION}"
    COMPONENT Runtime)
get_filename_component(
    LUMEN_COMPILER_RUNTIME_DIRECTORY
    "${CMAKE_CXX_COMPILER}"
    DIRECTORY)
set(LUMEN_RUNTIME_SEARCH_DIRECTORIES
    "${LUMEN_COMPILER_RUNTIME_DIRECTORY}")
if(TARGET SDL3::SDL3)
    list(APPEND LUMEN_RUNTIME_SEARCH_DIRECTORIES
        "$<TARGET_FILE_DIR:SDL3::SDL3>")
endif()
if(TARGET Vulkan::Vulkan)
    list(APPEND LUMEN_RUNTIME_SEARCH_DIRECTORIES
        "$<TARGET_FILE_DIR:Vulkan::Vulkan>")
endif()
install(
    RUNTIME_DEPENDENCY_SET lumen_native_dependencies
    DESTINATION "${LUMEN_NATIVE_DESTINATION}"
    PRE_EXCLUDE_REGEXES
        "^api-ms-"
        "^ext-ms-"
    POST_EXCLUDE_REGEXES
        "[/\\\\][Ww][Ii][Nn][Dd][Oo][Ww][Ss][/\\\\][Ss][Yy][Ss][Tt][Ee][Mm]32[/\\\\]"
        "^/lib/"
        "^/lib64/"
        "^/usr/lib/"
        "^/usr/lib64/"
        "^/System/Library/"
    DIRECTORIES ${LUMEN_RUNTIME_SEARCH_DIRECTORIES}
    COMPONENT Runtime)

install(
    DIRECTORY
        "${CMAKE_CURRENT_SOURCE_DIR}/dist/cli"
        "${CMAKE_CURRENT_SOURCE_DIR}/dist/shared"
    DESTINATION "${LUMEN_APP_DESTINATION}/dist"
    COMPONENT Runtime
    PATTERN "tests" EXCLUDE
    PATTERN "main.js" EXCLUDE
    PATTERN "application.js" EXCLUDE
    PATTERN "dashboard.js" EXCLUDE
    PATTERN "*.d.ts" EXCLUDE
    PATTERN "*.d.ts.map" EXCLUDE
    PATTERN "*.js.map" EXCLUDE)
install(
    FILES "${CMAKE_CURRENT_SOURCE_DIR}/dist/edge/generated/lumen_v2.js"
    DESTINATION "${LUMEN_APP_DESTINATION}/dist/edge/generated"
    COMPONENT Runtime)
# Early RPMs owned symlinks under app/node_modules. Keep the deployed
# directories under dist so upgrades can remove those links safely.
install(
    DIRECTORY "${LUMEN_NODE_MODULES}/"
    DESTINATION "${LUMEN_APP_DESTINATION}/dist/node_modules"
    COMPONENT Runtime
    PATTERN ".cache" EXCLUDE
    PATTERN ".pnpm" EXCLUDE
    PATTERN ".modules.yaml" EXCLUDE
    PATTERN ".pnpm-workspace-state-v1.json" EXCLUDE)
file(READ "${LUMEN_DESKTOP_RUNTIME}/package.json" metadata)
string(JSON metadata SET "${metadata}" version "\"${LUMEN_RELEASE_VERSION}\"")
file(WRITE "${CMAKE_CURRENT_BINARY_DIR}/packaging/package.json" "${metadata}\n")
install(
    FILES
        "${CMAKE_CURRENT_BINARY_DIR}/packaging/package.json"
        "${CMAKE_CURRENT_SOURCE_DIR}/CHANGELOG.md"
        "${LUMEN_DESKTOP_RUNTIME}/pnpm-lock.yaml"
        "${LUMEN_DESKTOP_RUNTIME}/pnpm-workspace.yaml"
    DESTINATION "${LUMEN_APP_DESTINATION}"
    COMPONENT Runtime)
install(
    DIRECTORY "${LUMEN_GUIDE_DIST}/"
    DESTINATION "${LUMEN_GUIDE_DESTINATION}"
    COMPONENT Runtime
    # Both distribution formats embed another copy of the installed guide.
    PATTERN "standalone.html" EXCLUDE
    PATTERN "server" EXCLUDE)
install(
    FILES
        "${CMAKE_CURRENT_SOURCE_DIR}/models/manifest.json"
    DESTINATION "${LUMEN_RESOURCE_DESTINATION}/models"
    COMPONENT Runtime)
install(
    FILES "${CMAKE_CURRENT_SOURCE_DIR}/protocol/lumen.proto"
    DESTINATION "${LUMEN_RESOURCE_DESTINATION}/protocol"
    COMPONENT Runtime)
install(
    DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/scenarios/"
    DESTINATION "${LUMEN_RESOURCE_DESTINATION}/examples/scenarios"
    COMPONENT Runtime
    FILES_MATCHING PATTERN "*.sim")
install(
    FILES
        "${CMAKE_CURRENT_SOURCE_DIR}/packaging/BUILD-VERIFICATION.txt"
        "${CMAKE_CURRENT_SOURCE_DIR}/packaging/THIRD-PARTY-NOTICES.txt"
    DESTINATION "${LUMEN_APP_ROOT}"
    COMPONENT Runtime)
install(
    FILES "${LUMEN_NODE_LICENSE}"
    DESTINATION "${LUMEN_RUNTIME_DESTINATION}"
    RENAME "NODE-LICENSE.txt"
    COMPONENT Runtime)

if(WIN32)
    install(
        PROGRAMS "${LUMEN_PRIVATE_NODE}"
        DESTINATION "${LUMEN_RUNTIME_DESTINATION}"
        COMPONENT Runtime)
    set_property(INSTALL "native/lumen_editor_native.exe"
        PROPERTY CPACK_START_MENU_SHORTCUTS "LumenSight Editor")
else()
    install(PROGRAMS "${LUMEN_PRIVATE_NODE}"
        DESTINATION "${LUMEN_RUNTIME_DESTINATION}/bin" COMPONENT Runtime)
    if(NOT APPLE)
        install(FILES "${CMAKE_CURRENT_SOURCE_DIR}/packaging/linux/lumensight.desktop"
            DESTINATION "usr/share/applications" COMPONENT Runtime)
    endif()
endif()

if(APPLE)
    configure_file(
        "${CMAKE_CURRENT_SOURCE_DIR}/packaging/macos/Info.plist.in"
        "${CMAKE_CURRENT_BINARY_DIR}/packaging/Info.plist"
        @ONLY)
    install(
        FILES "${CMAKE_CURRENT_BINARY_DIR}/packaging/Info.plist"
        DESTINATION "${LUMEN_BUNDLE}"
        COMPONENT Runtime)
endif()

set(CPACK_PACKAGE_NAME "LumenSight")
set(CPACK_PACKAGE_VENDOR "LumenSight Project")
set(CPACK_PACKAGE_CONTACT "LumenSight Project")
set(CPACK_PACKAGE_DESCRIPTION_SUMMARY
    "Self-hosted spatial twin and visibility-driven lighting")
set(CPACK_PACKAGE_VERSION "${PROJECT_VERSION}")
set(CPACK_PACKAGE_DIRECTORY
    "${CMAKE_CURRENT_SOURCE_DIR}/outputs/releases/${LUMEN_RELEASE_VERSION}")
set(CPACK_PACKAGE_FILE_NAME
    "LumenSight-${LUMEN_RELEASE_VERSION}-${LUMEN_PACKAGE_PLATFORM}-${LUMEN_PACKAGE_ARCH}")
if(APPLE)
    # Productbuild emits the installer's package reference from this component.
    set(CPACK_COMPONENTS_ALL Runtime)
    set(CPACK_COMPONENT_RUNTIME_REQUIRED ON)
    # Keep the Keychain client byte-for-byte identical to the tested executable.
    set(CPACK_STRIP_FILES OFF)
else()
    set(CPACK_MONOLITHIC_INSTALL ON)
    set(CPACK_STRIP_FILES ON)
endif()

if(WIN32)
    set(CPACK_GENERATOR "WIX")
    set(CPACK_WIX_VERSION 3)
    set(CPACK_PACKAGE_INSTALL_DIRECTORY "LumenSight/Lumen")
    set(CPACK_WIX_INSTALL_SCOPE "perMachine")
    set(CPACK_WIX_ARCHITECTURE "${LUMEN_PACKAGE_ARCH}")
    set(CPACK_WIX_PRODUCT_GUID "*")
    if(LUMEN_PACKAGE_ARCH STREQUAL "arm64")
        set(CPACK_WIX_UPGRADE_GUID
            "BF96ED6C-85F4-4C14-8E65-D66543706DA8")
    else()
        set(CPACK_WIX_UPGRADE_GUID
            "6A29D77B-C826-4DE4-9E28-2F16EA9F5C01")
    endif()
    set(CPACK_WIX_PROGRAM_MENU_FOLDER "LumenSight")
    # MSI costs files before removing the previous product. An older private
    # runtime must still be copied when an operator switches channels.
    set(CPACK_WIX_PROPERTY_REINSTALLMODE "amus")
    # CMake 3.30+ keeps the Candle template separately from the WiX 4 one.
    file(READ "${CMAKE_ROOT}/Modules/Internal/CPack/WIX-v3/WIX.template.in" wix)
    string(REGEX REPLACE "AllowSameVersionUpgrades=\"yes\"[ \r\n]+DowngradeErrorMessage=\"[^\"]+\""
        "AllowDowngrades=\"yes\"" wix "${wix}")
    if(NOT wix MATCHES "AllowDowngrades=" OR NOT wix MATCHES "afterInstallInitialize")
        message(FATAL_ERROR "Review the new WiX template's channel-switch handling.")
    endif()
    set(CPACK_WIX_TEMPLATE "${CMAKE_CURRENT_BINARY_DIR}/packaging/wix.template.in")
    file(WRITE "${CPACK_WIX_TEMPLATE}" "${wix}")
elseif(APPLE)
    set(CPACK_GENERATOR "productbuild")
    set(CPACK_PACKAGING_INSTALL_PREFIX "/")
    set(CPACK_PRODUCTBUILD_IDENTIFIER "io.lumensight.lumen")
    set(CPACK_COMPONENT_RUNTIME_PLIST "${CMAKE_CURRENT_BINARY_DIR}/packaging/Runtime.plist")
    configure_file("${CMAKE_CURRENT_SOURCE_DIR}/packaging/macos/Runtime.plist.in"
        "${CPACK_COMPONENT_RUNTIME_PLIST}" @ONLY)
    set(CPACK_POSTFLIGHT_RUNTIME_SCRIPT "${CMAKE_CURRENT_SOURCE_DIR}/packaging/macos/finish-upgrade.sh")
    set(CPACK_PRODUCTBUILD_DOMAINS ON)
    set(CPACK_PRODUCTBUILD_DOMAINS_ANYWHERE OFF)
    set(CPACK_PRODUCTBUILD_DOMAINS_USER OFF)
    set(CPACK_PRODUCTBUILD_DOMAINS_ROOT ON)
    if(LUMEN_APPLE_INSTALLER_IDENTITY)
        set(CPACK_PRODUCTBUILD_IDENTITY_NAME
            "${LUMEN_APPLE_INSTALLER_IDENTITY}")
        set(CPACK_PKGBUILD_IDENTITY_NAME
            "${LUMEN_APPLE_INSTALLER_IDENTITY}")
    endif()
else()
    set(CPACK_GENERATOR "DEB;RPM")
    set(CPACK_PACKAGING_INSTALL_PREFIX "/")
    string(REPLACE "-nightly." "~nightly." CPACK_DEBIAN_PACKAGE_VERSION "${LUMEN_RELEASE_VERSION}")
    string(REPLACE "-nightly." "~nightly." CPACK_RPM_PACKAGE_VERSION "${LUMEN_RELEASE_VERSION}")
    set(CPACK_DEBIAN_PACKAGE_NAME "lumensight")
    set(CPACK_DEBIAN_PACKAGE_MAINTAINER "LumenSight Project")
    set(CPACK_DEBIAN_PACKAGE_DEPENDS "libsecret-tools, xdg-utils")
    set(CPACK_DEBIAN_PACKAGE_SHLIBDEPS ON)
    set(CPACK_DEBIAN_FILE_NAME
        "LumenSight-${LUMEN_RELEASE_VERSION}-linux-${LUMEN_PACKAGE_ARCH}.deb")
    set(CPACK_RPM_PACKAGE_NAME "lumensight")
    set(CPACK_RPM_PACKAGE_REQUIRES "libsecret, xdg-utils")
    set(CPACK_RPM_PACKAGE_AUTOREQ ON)
    set(CPACK_RPM_FILE_NAME
        "LumenSight-${LUMEN_RELEASE_VERSION}-linux-${LUMEN_PACKAGE_ARCH}.rpm")
endif()

include(CPack)
