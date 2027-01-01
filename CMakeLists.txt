cmake_minimum_required(VERSION 3.22)

set(LUMEN_PACKAGE_JSON "${CMAKE_CURRENT_SOURCE_DIR}/package.json")
if(NOT EXISTS "${LUMEN_PACKAGE_JSON}")
    message(FATAL_ERROR
        "The root package.json is required and owns the LumenSight version.")
endif()
file(READ "${LUMEN_PACKAGE_JSON}" LUMEN_PACKAGE_JSON_CONTENT)
string(
    JSON LUMEN_PROJECT_VERSION
    ERROR_VARIABLE LUMEN_PACKAGE_VERSION_ERROR
    GET "${LUMEN_PACKAGE_JSON_CONTENT}" version)
if(LUMEN_PACKAGE_VERSION_ERROR
   OR NOT LUMEN_PROJECT_VERSION MATCHES "^[0-9]+\\.[0-9]+\\.[0-9]+$")
    message(FATAL_ERROR
        "package.json must contain a numeric SemVer version; found "
        "'${LUMEN_PROJECT_VERSION}'.")
endif()
file(
    READ
    "${CMAKE_CURRENT_SOURCE_DIR}/guide-site/package.json"
    LUMEN_GUIDE_PACKAGE_JSON_CONTENT)
string(
    JSON LUMEN_GUIDE_VERSION
    ERROR_VARIABLE LUMEN_GUIDE_VERSION_ERROR
    GET "${LUMEN_GUIDE_PACKAGE_JSON_CONTENT}" version)
if(LUMEN_GUIDE_VERSION_ERROR
   OR NOT LUMEN_GUIDE_VERSION STREQUAL LUMEN_PROJECT_VERSION)
    message(FATAL_ERROR
        "guide-site/package.json version '${LUMEN_GUIDE_VERSION}' must match "
        "the authoritative root version '${LUMEN_PROJECT_VERSION}'.")
endif()

project(lumen_sight
    VERSION "${LUMEN_PROJECT_VERSION}"
    DESCRIPTION "Continuous spatial twin and deterministic visibility simulator"
    LANGUAGES CXX)

# The package version stays numeric for native tools. The running app and its
# update service share the complete release identity, including Nightly builds.
set(LUMEN_RELEASE_VERSION "" CACHE STRING "Published desktop version (defaults to package.json)")
if(LUMEN_RELEASE_VERSION STREQUAL "")
    set(LUMEN_RELEASE_VERSION "${PROJECT_VERSION}")
elseif(NOT LUMEN_RELEASE_VERSION STREQUAL PROJECT_VERSION)
    string(REGEX MATCH "^([0-9]+[.][0-9]+[.][0-9]+)-nightly[.]([0-9]+)[.][1-9][0-9]*$"
        LUMEN_NIGHTLY_VERSION "${LUMEN_RELEASE_VERSION}")
    string(LENGTH "${CMAKE_MATCH_2}" LUMEN_TIMESTAMP_LENGTH)
    if(NOT LUMEN_NIGHTLY_VERSION OR NOT CMAKE_MATCH_1 STREQUAL PROJECT_VERSION
       OR NOT LUMEN_TIMESTAMP_LENGTH EQUAL 12)
        message(FATAL_ERROR "The release identifier must match package.json, optionally with a Nightly suffix.")
    endif()
endif()

option(LUMEN_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(LUMEN_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
option(LUMEN_EDGE_TOOLS_ONLY "Configure only the controller image's native tools" OFF)
option(
    LUMEN_BUILD_GRAPHICAL_EDITOR
    "Build the SDL3/Vulkan graphical editor when its dependencies are available"
    ON)
option(
    LUMEN_REQUIRE_GRAPHICAL_EDITOR
    "Fail configuration instead of disabling the graphical editor when its dependencies are unavailable"
    OFF)
option(
    LUMEN_REQUIRE_VULKAN_EDITOR
    "Fail configuration when the optional Vulkan editor backend is unavailable"
    OFF)
option(
    LUMEN_STATIC_MINGW_RUNTIME
    "Statically link the MinGW GCC runtimes to avoid PATH-dependent DLL conflicts"
    ON)
option(
    LUMEN_ENABLE_PACKAGING
    "Install the desktop application, native tools, guide, and private Node runtime"
    OFF)
set(
    LUMEN_NODE_RUNTIME_DIR
    ""
    CACHE PATH
    "Directory containing node.exe or bin/node for a production package")

function(lumen_target target)
    cmake_parse_arguments(
        LUMEN_TARGET
        "DYNAMIC_MINGW_RUNTIME"
        ""
        ""
        ${ARGN})
    target_include_directories(${target} PUBLIC include)
    target_compile_features(${target} PUBLIC cxx_std_20)
    if(WIN32)
        # Third-party headers (including curl) can include windows.h first.
        target_compile_definitions(${target} PRIVATE NOMINMAX)
    endif()
    if(MSVC)
        target_compile_options(${target} PRIVATE /W4 /permissive-)
        if(LUMEN_WARNINGS_AS_ERRORS)
            target_compile_options(${target} PRIVATE /WX)
        endif()
    else()
        target_compile_options(${target} PRIVATE
            -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
        if(LUMEN_WARNINGS_AS_ERRORS)
            target_compile_options(${target} PRIVATE -Werror)
        endif()
        if(LUMEN_ENABLE_SANITIZERS)
            target_compile_options(${target} PRIVATE
                -fsanitize=address,undefined -fno-omit-frame-pointer)
            target_link_options(${target} PRIVATE -fsanitize=address,undefined)
        endif()
    endif()

    # Git for Windows and other tools commonly add a different MinGW runtime to
    # PATH. A GCC-built executable can then load that older libstdc++-6.dll and
    # fail before main() with an entry-point error. Keep release/test binaries
    # self-contained by default; adapters may opt out for packaging if needed.
    get_target_property(lumen_target_type ${target} TYPE)
    if(MINGW
       AND LUMEN_STATIC_MINGW_RUNTIME
       AND NOT LUMEN_TARGET_DYNAMIC_MINGW_RUNTIME
       AND lumen_target_type STREQUAL "EXECUTABLE")
        target_link_options(${target} PRIVATE -static)
    endif()
endfunction()

# The deterministic oracle. It intentionally has no networking, image, device,
# ML runtime, OpenCV, OpenVDB, Embree, SDL, or Home Assistant dependency.
add_library(lumen_core src/engine.cpp)
lumen_target(lumen_core)

add_library(lumen_world src/world.cpp src/voxel_grid.cpp)
target_link_libraries(lumen_world PUBLIC lumen_core)
lumen_target(lumen_world)
# A stored voxel face and the same inline calculation during picking must
# round identically, including in translation units that consume world.hpp.
if(NOT MSVC)
    target_compile_options(lumen_world PUBLIC -ffp-contract=off)
endif()

add_library(lumen_protocol src/protocol.cpp)
target_link_libraries(lumen_protocol PUBLIC lumen_world)
lumen_target(lumen_protocol)

add_library(lumen_reconstruction src/reconstruction.cpp)
target_link_libraries(lumen_reconstruction PUBLIC lumen_protocol)
lumen_target(lumen_reconstruction)

add_executable(lumen_edge_oracle src/edge_oracle_main.cpp)
target_link_libraries(lumen_edge_oracle PRIVATE lumen_world lumen_core)
lumen_target(lumen_edge_oracle)

add_executable(lumen_reconstruct src/reconstruct_main.cpp)
target_link_libraries(lumen_reconstruct PRIVATE lumen_reconstruction)
lumen_target(lumen_reconstruct)

# The controller image supplies only the sources of these two programs.
# Never let its smaller source tree turn a full verification into a no-op.
include(CTest)
if(LUMEN_EDGE_TOOLS_ONLY)
    if(BUILD_TESTING OR LUMEN_ENABLE_PACKAGING OR LUMEN_BUILD_GRAPHICAL_EDITOR
       OR LUMEN_REQUIRE_GRAPHICAL_EDITOR OR LUMEN_REQUIRE_VULKAN_EDITOR)
        message(FATAL_ERROR
            "LUMEN_EDGE_TOOLS_ONLY requires testing, packaging and graphics to be disabled.")
    endif()
    return()
endif()

add_library(lumen_adapters src/adapters.cpp src/mobile_capture.cpp)
target_link_libraries(lumen_adapters PUBLIC lumen_reconstruction)
lumen_target(lumen_adapters)

add_library(lumen_editor_model src/editor.cpp)
target_link_libraries(lumen_editor_model PUBLIC lumen_world)
lumen_target(lumen_editor_model)

add_library(lumen_editor_graphics src/editor_graphics.cpp)
lumen_target(lumen_editor_graphics)

add_library(
    lumen_editor_renderer
    src/editor_renderer.cpp
    src/editor_renderer_vulkan.cpp)
target_link_libraries(
    lumen_editor_renderer PUBLIC lumen_editor_graphics)
lumen_target(lumen_editor_renderer)

add_library(lumen_editor_app src/editor_app.cpp)
target_link_libraries(lumen_editor_app PUBLIC lumen_editor_model)
lumen_target(lumen_editor_app)

# Archive and transport helpers live in the managed editor adapter, never in
# the deterministic core.
add_library(lumen_managed_world src/managed_world.cpp)
lumen_target(lumen_managed_world)

add_library(lumen_visibility INTERFACE)
target_link_libraries(lumen_visibility INTERFACE lumen_core lumen_world)

add_library(lumen_sim_support src/scenario.cpp)
target_link_libraries(lumen_sim_support PUBLIC
    lumen_visibility lumen_reconstruction lumen_adapters
    lumen_editor_app lumen_editor_graphics)
lumen_target(lumen_sim_support)

add_executable(lumen_sim src/main.cpp)
target_link_libraries(lumen_sim PRIVATE lumen_sim_support)
lumen_target(lumen_sim)

add_executable(lumen_editor src/editor_main.cpp)
target_link_libraries(lumen_editor PRIVATE lumen_editor_model)
lumen_target(lumen_editor)

set(LUMEN_GRAPHICAL_EDITOR_AVAILABLE OFF)
set(LUMEN_VULKAN_EDITOR_AVAILABLE OFF)
if(LUMEN_BUILD_GRAPHICAL_EDITOR)
    find_package(SDL3 CONFIG QUIET)
    # A vcpkg ImGui build with vulkan-binding declares Vulkan as a package
    # dependency, while a portable-only ImGui package does not. Probe Vulkan
    # first so either package shape can be consumed.
    find_package(Vulkan QUIET)
    find_package(imgui CONFIG QUIET)
    find_package(volk CONFIG QUIET)
    find_package(VulkanMemoryAllocator CONFIG QUIET)
    # Binary WebSockets and generated Protobuf remain native editor adapter
    # dependencies. They are intentionally absent from lumen_core.
    find_package(CURL 7.86 CONFIG QUIET)
    find_package(Protobuf CONFIG QUIET)

    set(LUMEN_PORTABLE_GRAPHICS_MISSING "")
    if(NOT TARGET SDL3::SDL3)
        list(APPEND LUMEN_PORTABLE_GRAPHICS_MISSING SDL3)
    endif()
    if(NOT TARGET imgui::imgui)
        list(APPEND LUMEN_PORTABLE_GRAPHICS_MISSING "Dear ImGui")
    endif()
    if(NOT TARGET CURL::libcurl)
        list(APPEND LUMEN_PORTABLE_GRAPHICS_MISSING "libcurl 7.86+")
    endif()
    if(NOT TARGET protobuf::libprotobuf
       OR NOT TARGET protobuf::protoc)
        list(APPEND LUMEN_PORTABLE_GRAPHICS_MISSING "Protobuf")
    endif()

    set(LUMEN_VULKAN_GRAPHICS_MISSING "")
    if(NOT TARGET Vulkan::Vulkan)
        list(APPEND LUMEN_VULKAN_GRAPHICS_MISSING Vulkan)
    endif()
    if(NOT TARGET volk::volk_headers)
        list(APPEND LUMEN_VULKAN_GRAPHICS_MISSING volk)
    endif()
    if(NOT TARGET GPUOpen::VulkanMemoryAllocator)
        list(APPEND LUMEN_VULKAN_GRAPHICS_MISSING VMA)
    endif()
    if(NOT LUMEN_PORTABLE_GRAPHICS_MISSING)
        set(
            LUMEN_EDITOR_PROTO_GENERATED_DIR
            "${CMAKE_CURRENT_BINARY_DIR}/generated/editor-protocol")
        file(MAKE_DIRECTORY "${LUMEN_EDITOR_PROTO_GENERATED_DIR}")
        set(
            LUMEN_EDITOR_PROTO_SOURCE
            "${CMAKE_CURRENT_SOURCE_DIR}/protocol/lumen_v2.proto")
        set(
            LUMEN_EDITOR_PROTO_GENERATED_HEADER
            "${LUMEN_EDITOR_PROTO_GENERATED_DIR}/lumen_v2.pb.h")
        set(
            LUMEN_EDITOR_PROTO_GENERATED_SOURCE
            "${LUMEN_EDITOR_PROTO_GENERATED_DIR}/lumen_v2.pb.cc")
        add_custom_command(
            OUTPUT
                "${LUMEN_EDITOR_PROTO_GENERATED_HEADER}"
                "${LUMEN_EDITOR_PROTO_GENERATED_SOURCE}"
            COMMAND
                "$<TARGET_FILE:protobuf::protoc>"
                "--proto_path=${CMAKE_CURRENT_SOURCE_DIR}/protocol"
                "--cpp_out=${LUMEN_EDITOR_PROTO_GENERATED_DIR}"
                "${LUMEN_EDITOR_PROTO_SOURCE}"
            DEPENDS
                "${LUMEN_EDITOR_PROTO_SOURCE}"
                protobuf::protoc
            COMMENT
                "Generating protocol-v2 C++ messages for the editor adapter"
            VERBATIM)
        add_library(
            lumen_editor_protocol_v2_generated STATIC
            "${LUMEN_EDITOR_PROTO_GENERATED_SOURCE}"
            "${LUMEN_EDITOR_PROTO_GENERATED_HEADER}")
        target_include_directories(
            lumen_editor_protocol_v2_generated
            SYSTEM PUBLIC "${LUMEN_EDITOR_PROTO_GENERATED_DIR}")
        target_link_libraries(
            lumen_editor_protocol_v2_generated
            PUBLIC protobuf::libprotobuf)
        target_compile_features(
            lumen_editor_protocol_v2_generated PUBLIC cxx_std_20)

        add_library(
            lumen_editor_live_transport
            src/editor_live_transport.cpp)
        target_link_libraries(
            lumen_editor_live_transport
            PUBLIC lumen_editor_app
            PRIVATE
                CURL::libcurl
                lumen_editor_protocol_v2_generated)
        lumen_target(lumen_editor_live_transport)

        if(NOT LUMEN_VULKAN_GRAPHICS_MISSING)
            target_link_libraries(
                lumen_editor_renderer PRIVATE
                    SDL3::SDL3
                    volk::volk_headers
                    GPUOpen::VulkanMemoryAllocator
                    ${CMAKE_DL_LIBS})
            target_compile_definitions(
                lumen_editor_renderer PRIVATE
                LUMEN_ENABLE_VULKAN_EDITOR=1)
            set(LUMEN_VULKAN_EDITOR_AVAILABLE ON)
        elseif(LUMEN_REQUIRE_VULKAN_EDITOR)
            list(
                JOIN LUMEN_VULKAN_GRAPHICS_MISSING
                ", "
                LUMEN_VULKAN_GRAPHICS_MISSING_TEXT)
            message(
                FATAL_ERROR
                "The Vulkan editor backend requires: "
                "${LUMEN_VULKAN_GRAPHICS_MISSING_TEXT}")
        else()
            list(
                JOIN LUMEN_VULKAN_GRAPHICS_MISSING
                ", "
                LUMEN_VULKAN_GRAPHICS_MISSING_TEXT)
            message(
                STATUS
                "The graphical editor will use its portable renderer because "
                "the Vulkan backend requires: "
                "${LUMEN_VULKAN_GRAPHICS_MISSING_TEXT}")
        endif()

        add_executable(lumen_editor_native
            src/editor_sdl.cpp
            src/editor_widgets.cpp
            src/editor_workspace.cpp)
        if(WIN32)
            set_target_properties(lumen_editor_native PROPERTIES WIN32_EXECUTABLE TRUE)
        endif()
        if(NOT LUMEN_ENABLE_PACKAGING)
            find_program(LUMEN_DESKTOP_DEV_NODE NAMES node node.exe)
            if(NOT LUMEN_DESKTOP_DEV_NODE)
                set(LUMEN_DESKTOP_DEV_NODE "node")
            endif()
            target_compile_definitions(lumen_editor_native PRIVATE
                LUMEN_DESKTOP_SOURCE_ROOT="${CMAKE_CURRENT_SOURCE_DIR}"
                LUMEN_DESKTOP_DEV_NODE="${LUMEN_DESKTOP_DEV_NODE}")
        endif()
        target_link_libraries(
            lumen_editor_native PRIVATE
                lumen_editor_app
                lumen_editor_live_transport
                lumen_managed_world
                lumen_editor_graphics
                lumen_editor_renderer
                SDL3::SDL3
                imgui::imgui)
        target_compile_definitions(
            lumen_editor_native PRIVATE
            LUMEN_ENABLE_CROSS_PLATFORM_EDITOR=1
            LUMEN_VERSION="${LUMEN_RELEASE_VERSION}")
        if(LUMEN_VULKAN_EDITOR_AVAILABLE)
            target_link_libraries(
                lumen_editor_native PRIVATE Vulkan::Vulkan)
            target_compile_definitions(
                lumen_editor_native PRIVATE
                LUMEN_SDL_VULKAN_AVAILABLE=1)
        else()
            target_compile_definitions(
                lumen_editor_native PRIVATE
                LUMEN_SDL_VULKAN_AVAILABLE=0)
        endif()
        if(WIN32)
            target_link_libraries(lumen_editor_native PRIVATE crypt32)
        endif()
        lumen_target(
            lumen_editor_native DYNAMIC_MINGW_RUNTIME)
        if(WIN32)
            set(LUMEN_EDITOR_RUNTIME_DLLS
                "$<TARGET_RUNTIME_DLLS:lumen_editor_native>")
            if(MINGW)
                # CMake's TARGET_RUNTIME_DLLS does not currently follow the
                # indirect zlib dependency of the MinGW libcurl import target.
                # Keep the editor/tests self-contained instead of relying on a
                # developer's PATH to provide an ABI-compatible libz.dll.
                find_file(
                    LUMEN_ZLIB_RUNTIME_PATH
                    NAMES libz.dll
                    PATHS
                        "${VCPKG_INSTALLED_DIR}/${VCPKG_TARGET_TRIPLET}/bin"
                    NO_DEFAULT_PATH
                    REQUIRED)
                list(APPEND
                    LUMEN_EDITOR_RUNTIME_DLLS
                    "${LUMEN_ZLIB_RUNTIME_PATH}")
                get_filename_component(
                    LUMEN_MINGW_RUNTIME_DIRECTORY
                    "${CMAKE_CXX_COMPILER}"
                    DIRECTORY)
                foreach(runtime_name IN ITEMS
                        libgcc_s_seh-1.dll
                        libstdc++-6.dll
                        libwinpthread-1.dll)
                    find_file(
                        "LUMEN_${runtime_name}_PATH"
                        NAMES "${runtime_name}"
                        PATHS "${LUMEN_MINGW_RUNTIME_DIRECTORY}"
                        NO_DEFAULT_PATH
                        REQUIRED)
                    list(APPEND
                        LUMEN_EDITOR_RUNTIME_DLLS
                        "${LUMEN_${runtime_name}_PATH}")
                endforeach()
            endif()
            add_custom_command(
                TARGET lumen_editor_native
                POST_BUILD
                COMMAND
                    "${CMAKE_COMMAND}" -E copy_if_different
                    ${LUMEN_EDITOR_RUNTIME_DLLS}
                    "$<TARGET_FILE_DIR:lumen_editor_native>"
                COMMENT
                    "Synchronizing native editor runtime libraries"
                COMMAND_EXPAND_LISTS)
        endif()
        set(LUMEN_GRAPHICAL_EDITOR_AVAILABLE ON)
    else()
        list(
            JOIN LUMEN_PORTABLE_GRAPHICS_MISSING
            ", "
            LUMEN_PORTABLE_GRAPHICS_MISSING_TEXT)
        string(
            CONCAT LUMEN_GRAPHICS_MESSAGE
            "The graphical editor is disabled because these dependencies "
            "were not found: ${LUMEN_PORTABLE_GRAPHICS_MISSING_TEXT}. "
            "Configure with the repository vcpkg manifest to enable it.")
        if(LUMEN_REQUIRE_GRAPHICAL_EDITOR)
            message(FATAL_ERROR "${LUMEN_GRAPHICS_MESSAGE}")
        else()
            message(STATUS "${LUMEN_GRAPHICS_MESSAGE}")
        endif()
    endif()
endif()

add_executable(lumen_mobile_sim src/mobile_sim_main.cpp)
target_link_libraries(lumen_mobile_sim PRIVATE lumen_adapters)
lumen_target(lumen_mobile_sim)

add_custom_target(
    lumen_ready
    DEPENDS
        lumen_editor
        lumen_mobile_sim
        lumen_reconstruct
        lumen_sim)
if(TARGET lumen_editor_native)
    add_dependencies(lumen_ready lumen_editor_native)
endif()
if(TARGET lumen_editor_runtime_sync)
    add_dependencies(lumen_ready lumen_editor_runtime_sync)
endif()
if(WIN32)
    add_executable(lumen_session_dpapi src/session_dpapi_main.cpp)
    target_link_libraries(lumen_session_dpapi PRIVATE crypt32)
    lumen_target(lumen_session_dpapi)
    add_dependencies(lumen_ready lumen_session_dpapi)
elseif(APPLE)
    find_library(LUMEN_SECURITY_FRAMEWORK Security REQUIRED)
    find_library(LUMEN_CORE_FOUNDATION_FRAMEWORK CoreFoundation REQUIRED)
    add_executable(lumen_session_keychain src/session_keychain_main.cpp)
    target_link_libraries(lumen_session_keychain PRIVATE
        "${LUMEN_SECURITY_FRAMEWORK}" "${LUMEN_CORE_FOUNDATION_FRAMEWORK}")
    lumen_target(lumen_session_keychain)
    add_dependencies(lumen_ready lumen_session_keychain)
    if(TARGET lumen_editor_native)
        add_dependencies(lumen_editor_native lumen_session_keychain)
    endif()
endif()

if(BUILD_TESTING)
    set(LUMEN_TEST_CATALOG "")

    function(lumen_register_test)
        set(one_value_arguments NAME SUITE DISPLAY)
        set(multi_value_arguments COMMAND)
        cmake_parse_arguments(
            LUMEN_TEST
            ""
            "${one_value_arguments}"
            "${multi_value_arguments}"
            ${ARGN})

        if(NOT LUMEN_TEST_NAME
           OR NOT LUMEN_TEST_SUITE
           OR NOT LUMEN_TEST_DISPLAY
           OR NOT LUMEN_TEST_COMMAND)
            message(FATAL_ERROR
                "lumen_register_test requires NAME, SUITE, DISPLAY, and COMMAND")
        endif()

        add_test(NAME "${LUMEN_TEST_NAME}" COMMAND ${LUMEN_TEST_COMMAND})
        set_tests_properties(
            "${LUMEN_TEST_NAME}"
            PROPERTIES LABELS "${LUMEN_TEST_SUITE}")
        set(
            LUMEN_TEST_CATALOG
            "${LUMEN_TEST_CATALOG}${LUMEN_TEST_NAME}\t${LUMEN_TEST_SUITE}\t${LUMEN_TEST_DISPLAY}\n"
            PARENT_SCOPE)
    endfunction()

    add_executable(lumen_unit_tests tests/unit_tests.cpp)
    target_link_libraries(lumen_unit_tests PRIVATE lumen_core)
    lumen_target(lumen_unit_tests)
    lumen_register_test(
        NAME unit
        SUITE unit
        DISPLAY "Core behavior"
        COMMAND lumen_unit_tests)

    add_executable(lumen_scenario_parser_tests tests/scenario_parser_tests.cpp)
    target_link_libraries(lumen_scenario_parser_tests PRIVATE lumen_sim_support)
    lumen_target(lumen_scenario_parser_tests)
    lumen_register_test(
        NAME scenario_parser
        SUITE unit
        DISPLAY "Scenario input validation"
        COMMAND lumen_scenario_parser_tests)

    add_executable(lumen_world_tests tests/world_tests.cpp)
    target_link_libraries(lumen_world_tests PRIVATE
        lumen_world lumen_reconstruction lumen_editor_model lumen_adapters)
    lumen_target(lumen_world_tests)
    lumen_register_test(
        NAME world
        SUITE world
        DISPLAY "World and editor behavior"
        COMMAND lumen_world_tests)

    add_executable(lumen_world_exception_tests tests/world_exception_tests.cpp)
    target_link_libraries(lumen_world_exception_tests PRIVATE
        lumen_world lumen_editor_graphics)
    if(MINGW)
        # Intercept stream allocations too; a DLL-owned libstdc++ allocator
        # would bypass the test executable's replacement operator new.
        target_link_options(lumen_world_exception_tests PRIVATE
            -static-libstdc++ -static-libgcc)
    endif()
    lumen_target(lumen_world_exception_tests)
    lumen_register_test(
        NAME world_exceptions
        SUITE world
        DISPLAY "World exception guarantees"
        COMMAND lumen_world_exception_tests)

    find_program(LUMEN_NODE_EXECUTABLE NAMES node node.exe)
    if(LUMEN_NODE_EXECUTABLE)
        add_executable(lumen_world_project_lock_probe tests/world_project_lock_probe.cpp)
        target_link_libraries(lumen_world_project_lock_probe PRIVATE lumen_world)
        lumen_target(lumen_world_project_lock_probe)
        lumen_register_test(
            NAME world_project_lock
            SUITE world
            DISPLAY "World project process exclusion and crash release"
            COMMAND "${LUMEN_NODE_EXECUTABLE}"
                "${CMAKE_CURRENT_SOURCE_DIR}/tests/world_project_lock_integration.mjs"
                "$<TARGET_FILE:lumen_world_project_lock_probe>")
        set_tests_properties(world_project_lock PROPERTIES TIMEOUT 45)
    endif()

    add_executable(
        lumen_reconstruct_cli_tests
        tests/reconstruct_cli_tests.cpp)
    target_link_libraries(
        lumen_reconstruct_cli_tests PRIVATE lumen_world)
    lumen_target(lumen_reconstruct_cli_tests)
    lumen_register_test(
        NAME reconstruction_cli_smoke
        SUITE smoke
        DISPLAY "Real reconstruction adapter process"
        COMMAND
            lumen_reconstruct_cli_tests
            "$<TARGET_FILE:lumen_reconstruct>")

    add_executable(lumen_edge_oracle_cli_tests tests/edge_oracle_cli_tests.cpp)
    target_link_libraries(lumen_edge_oracle_cli_tests PRIVATE lumen_world)
    lumen_target(lumen_edge_oracle_cli_tests)
    lumen_register_test(
        NAME edge_oracle_cli_smoke
        SUITE smoke
        DISPLAY "Real edge oracle readiness and lighting timing"
        COMMAND lumen_edge_oracle_cli_tests "$<TARGET_FILE:lumen_edge_oracle>")

    add_executable(lumen_editor_startup_tests tests/editor_startup_tests.cpp)
    target_link_libraries(lumen_editor_startup_tests PRIVATE lumen_editor_app)
    lumen_target(lumen_editor_startup_tests)
    lumen_register_test(
        NAME editor_startup
        SUITE smoke
        DISPLAY "Graphical editor startup and demo project"
        COMMAND lumen_editor_startup_tests)

    add_executable(lumen_editor_app_tests tests/editor_app_tests.cpp)
    target_link_libraries(lumen_editor_app_tests PRIVATE lumen_editor_app lumen_editor_renderer)
    lumen_target(lumen_editor_app_tests)
    lumen_register_test(
        NAME editor_app
        SUITE editor
        DISPLAY "Portable graphical editor application"
        COMMAND lumen_editor_app_tests)

    add_executable(
        lumen_managed_world_tests tests/managed_world_tests.cpp)
    target_link_libraries(
        lumen_managed_world_tests PRIVATE lumen_managed_world)
    lumen_target(lumen_managed_world_tests)
    lumen_register_test(
        NAME managed_world
        SUITE editor
        DISPLAY "Managed editor world bundle adapter"
        COMMAND lumen_managed_world_tests)

    add_executable(
        lumen_editor_graphics_tests tests/editor_graphics_tests.cpp)
    target_link_libraries(
        lumen_editor_graphics_tests PRIVATE lumen_editor_graphics)
    lumen_target(lumen_editor_graphics_tests)
    lumen_register_test(
        NAME editor_graphics
        SUITE editor
        DISPLAY "Graphics preferences and adapter selection"
        COMMAND lumen_editor_graphics_tests)

    add_executable(
        lumen_editor_renderer_tests tests/editor_renderer_tests.cpp)
    target_link_libraries(
        lumen_editor_renderer_tests PRIVATE lumen_editor_renderer)
    lumen_target(lumen_editor_renderer_tests)
    lumen_register_test(
        NAME editor_renderer
        SUITE editor
        DISPLAY "Renderer batching and unavailable-backend contract"
        COMMAND lumen_editor_renderer_tests)

    if(TARGET SDL3::SDL3 AND TARGET lumen_editor_native)
        add_executable(lumen_editor_process_tests tests/editor_process_tests.cpp)
        target_link_libraries(lumen_editor_process_tests PRIVATE SDL3::SDL3)
        lumen_target(lumen_editor_process_tests)
        lumen_register_test(
            NAME editor_process
            SUITE editor
            DISPLAY "Bounded native editor subprocess responses"
            COMMAND lumen_editor_process_tests)
        set_tests_properties(editor_process PROPERTIES TIMEOUT 30)
    endif()

    if(TARGET lumen_session_keychain)
        find_program(LUMEN_NODE_EXECUTABLE NAMES node)
        if(LUMEN_NODE_EXECUTABLE)
            lumen_register_test(
                NAME session_keychain
                SUITE editor
                DISPLAY "Binary macOS Keychain session round trip"
                COMMAND
                    "${LUMEN_NODE_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/tests/session_keychain_integration.mjs"
                    "$<TARGET_FILE:lumen_session_keychain>")
            set_tests_properties(session_keychain PROPERTIES TIMEOUT 60)
        endif()
    endif()

    if(TARGET lumen_editor_live_transport)
        add_executable(
            lumen_editor_live_transport_tests
            tests/editor_live_transport_tests.cpp)
        target_link_libraries(
            lumen_editor_live_transport_tests
            PRIVATE
                lumen_editor_live_transport
                lumen_editor_protocol_v2_generated)
        lumen_target(lumen_editor_live_transport_tests)
        lumen_register_test(
            NAME editor_live_transport
            SUITE editor
            DISPLAY "Binary managed editor live transport"
            COMMAND lumen_editor_live_transport_tests)
        find_program(LUMEN_NODE_EXECUTABLE NAMES node node.exe)
        if(LUMEN_NODE_EXECUTABLE)
            lumen_register_test(
                NAME editor_session_lock
                SUITE editor
                DISPLAY "Native protected session lock recovery"
                COMMAND
                    "${LUMEN_NODE_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/tests/editor_session_lock_integration.mjs"
                    "$<TARGET_FILE:lumen_editor_live_transport_tests>")
            set_tests_properties(editor_session_lock PROPERTIES TIMEOUT 20)
            lumen_register_test(
                NAME editor_live_http
                SUITE editor
                DISPLAY "Bounded native editor HTTP transfers"
                COMMAND
                    "${LUMEN_NODE_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/tests/editor_live_http_integration.mjs"
                    "$<TARGET_FILE:lumen_editor_live_transport_tests>")
            set_tests_properties(editor_live_http PROPERTIES TIMEOUT 15)
            lumen_register_test(
                NAME editor_live_websocket
                SUITE editor
                DISPLAY "Authenticated native editor WebSocket"
                COMMAND
                    "${LUMEN_NODE_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/tests/editor_live_websocket_integration.mjs"
                    "$<TARGET_FILE:lumen_editor_live_transport_tests>")
            set_tests_properties(
                editor_live_websocket PROPERTIES TIMEOUT 15)
            if(WIN32 AND TARGET lumen_editor_native)
                find_program(
                    LUMEN_OPENSSL_EXECUTABLE
                    NAMES openssl openssl.exe)
                find_program(
                    LUMEN_TAR_EXECUTABLE
                    NAMES tar tar.exe)
                if(LUMEN_OPENSSL_EXECUTABLE
                   AND LUMEN_TAR_EXECUTABLE)
                    lumen_register_test(
                        NAME native_editor_local_world
                        SUITE editor
                        DISPLAY "Active-edge native editor world writer"
                        COMMAND
                            "${LUMEN_NODE_EXECUTABLE}"
                            "${CMAKE_CURRENT_SOURCE_DIR}/tests/native_editor_local_world_integration.mjs"
                            "$<TARGET_FILE:lumen_editor_native>"
                            "$<TARGET_FILE:lumen_editor>"
                            "${LUMEN_OPENSSL_EXECUTABLE}"
                            "${LUMEN_TAR_EXECUTABLE}"
                            "$<TARGET_FILE:lumen_session_dpapi>")
                    set_tests_properties(
                        native_editor_local_world
                        PROPERTIES TIMEOUT 45)
                endif()
            endif()
        endif()
    endif()

    lumen_register_test(
        NAME editor_smoke
        SUITE smoke
        DISPLAY "Portable editor startup"
        COMMAND lumen_editor --snapshot)
    if(TARGET lumen_editor_native)
        lumen_register_test(
            NAME native_editor_software_override
            SUITE editor
            DISPLAY "Forced software rendering with an unavailable SDL preference"
            COMMAND lumen_editor_native --graphics-info --renderer=portable)
        set_tests_properties(
            native_editor_software_override
            PROPERTIES
                ENVIRONMENT
                    "LUMEN_FORCE_SOFTWARE_RENDERER=1;SDL_VIDEO_DRIVER=dummy;SDL_RENDER_DRIVER=unavailable-test-driver"
                TIMEOUT 15)
    endif()
    if(WIN32 AND TARGET lumen_editor_native)
        lumen_register_test(
            NAME native_editor_runtime_smoke
            SUITE smoke
            DISPLAY "Self-contained native editor startup"
            COMMAND lumen_editor_native
                --smoke-test
                --renderer=portable)
        set_tests_properties(
            native_editor_runtime_smoke
            PROPERTIES
                ENVIRONMENT
                    "PATH=$<TARGET_FILE_DIR:lumen_editor_native>\\;$ENV{SystemRoot}/System32\\;$ENV{SystemRoot}"
                TIMEOUT 30)
    endif()
    lumen_register_test(
        NAME mobile_capture_smoke
        SUITE smoke
        DISPLAY "Mobile capture"
        COMMAND lumen_mobile_sim)

    set(LUMEN_SCENARIOS
        "01_hysteresis|Lighting delay and recovery"
        "02_dynamic_door|Dynamic door visibility"
        "03_multicamera_reflection|Multiple cameras and mirror filtering"
        "04_posture_policy|Seated and standing visibility"
        "05_continuous_space|Continuous room geometry"
        "06_patch_policy|Incremental room updates"
        "07_editor_mesh_tools|Editor mesh tools"
        "08_person_zone_visibility|People and zone visibility"
        "09_person_path_transport|Person path playback"
        "10_person_path_visibility|Moving-person visibility"
        "11_desktop_control_contract|Desktop control adapter boundary"
        "12_editor_graphics_preferences|Editor graphics preferences"
        "13_blind_occupancy|Blind-section occupancy counting"
        "14_outdoor_property|Outdoor property lighting policy"
        "15_reconstruction_protection|Protected reconstruction edits"
        "16_managed_editor_authoring|Managed editor schema authoring"
        "17_deadline_numeric_bounds|Deadline numeric bounds"
        "18_fixture_mapping_union|Fixture mapping union"
        "19_eye_visibility|Eye-origin reachability and direction"
        "20_sight_apertures|Narrow openings and blocker evidence"
        "21_sight_uncertainty|Uncertain sight and bounded hold"
        "22_zone_posture|Delay policy for clear witnesses only")
    foreach(scenario_entry IN LISTS LUMEN_SCENARIOS)
        string(REPLACE "|" ";" scenario_fields "${scenario_entry}")
        list(GET scenario_fields 0 scenario)
        list(GET scenario_fields 1 scenario_display)
        lumen_register_test(
            NAME "scenario_${scenario}"
            SUITE scenario
            DISPLAY "${scenario_display}"
            COMMAND lumen_sim
                "${CMAKE_CURRENT_SOURCE_DIR}/scenarios/${scenario}.sim"
                --quiet)
    endforeach()

    add_custom_target(
        lumen_checks
        DEPENDS
            lumen_ready
            lumen_editor_startup_tests
            lumen_editor_app_tests
            lumen_managed_world_tests
            lumen_editor_graphics_tests
            lumen_editor_renderer_tests
            lumen_reconstruct_cli_tests
            lumen_edge_oracle
            lumen_edge_oracle_cli_tests
            lumen_unit_tests
            lumen_scenario_parser_tests
            lumen_world_tests
            lumen_world_exception_tests)
    if(TARGET lumen_world_project_lock_probe)
        add_dependencies(lumen_checks lumen_world_project_lock_probe)
    endif()
    if(TARGET lumen_editor_process_tests)
        add_dependencies(lumen_checks lumen_editor_process_tests)
    endif()
    if(TARGET lumen_editor_live_transport_tests)
        add_dependencies(
            lumen_checks lumen_editor_live_transport_tests)
    endif()

    file(
        GENERATE
        OUTPUT "${CMAKE_BINARY_DIR}/lumen-tests.tsv"
        CONTENT "${LUMEN_TEST_CATALOG}")
endif()

if(LUMEN_ENABLE_PACKAGING)
    include(cmake/LumenPackaging.cmake)
endif()
