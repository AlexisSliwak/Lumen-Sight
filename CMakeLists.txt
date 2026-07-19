cmake_minimum_required(VERSION 3.22)

project(lumen_sight
    VERSION 0.7.0
    DESCRIPTION "Continuous spatial twin and deterministic visibility simulator"
    LANGUAGES CXX)

option(LUMEN_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(LUMEN_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
option(
    LUMEN_BUILD_GRAPHICAL_EDITOR
    "Build the SDL3/Vulkan graphical editor when its dependencies are available"
    ON)
option(
    LUMEN_REQUIRE_GRAPHICAL_EDITOR
    "Fail configuration instead of keeping the CLI when graphical dependencies are unavailable"
    OFF)
option(
    LUMEN_STATIC_MINGW_RUNTIME
    "Statically link the MinGW GCC runtimes to avoid PATH-dependent DLL conflicts"
    ON)

function(lumen_target target)
    cmake_parse_arguments(
        LUMEN_TARGET
        "DYNAMIC_MINGW_RUNTIME"
        ""
        ""
        ${ARGN})
    target_include_directories(${target} PUBLIC include)
    target_compile_features(${target} PUBLIC cxx_std_20)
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

add_library(lumen_world src/world.cpp)
target_link_libraries(lumen_world PUBLIC lumen_core)
lumen_target(lumen_world)

add_library(lumen_protocol src/protocol.cpp)
target_link_libraries(lumen_protocol PUBLIC lumen_world)
lumen_target(lumen_protocol)

add_library(lumen_reconstruction src/reconstruction.cpp)
target_link_libraries(lumen_reconstruction PUBLIC lumen_protocol)
lumen_target(lumen_reconstruction)

add_library(lumen_adapters src/adapters.cpp src/mobile_capture.cpp)
target_link_libraries(lumen_adapters PUBLIC lumen_reconstruction)
lumen_target(lumen_adapters)

add_library(lumen_editor_model src/editor.cpp)
target_link_libraries(lumen_editor_model PUBLIC lumen_world)
lumen_target(lumen_editor_model)

add_library(lumen_editor_graphics src/editor_graphics.cpp)
lumen_target(lumen_editor_graphics)

add_library(lumen_editor_app src/editor_app.cpp)
target_link_libraries(lumen_editor_app PUBLIC lumen_editor_model)
lumen_target(lumen_editor_app)

add_library(lumen_visibility INTERFACE)
target_link_libraries(lumen_visibility INTERFACE lumen_core lumen_world)

add_library(lumen_sim_support src/scenario.cpp)
target_link_libraries(lumen_sim_support PUBLIC
    lumen_visibility lumen_reconstruction lumen_adapters
    lumen_editor_model lumen_editor_graphics)
lumen_target(lumen_sim_support)

add_executable(lumen_sim src/main.cpp)
target_link_libraries(lumen_sim PRIVATE lumen_sim_support)
lumen_target(lumen_sim)

add_executable(lumen_editor src/editor_main.cpp)
target_link_libraries(lumen_editor PRIVATE lumen_editor_model)
lumen_target(lumen_editor)

if(WIN32)
    add_executable(
        lumen_editor_native WIN32
        src/editor_win32.cpp
        src/editor_gpu_d3d11.cpp)
    target_link_libraries(
        lumen_editor_native PRIVATE
            lumen_editor_model lumen_visibility
            user32 gdi32 msimg32 dwmapi ole32 shell32
            d3d11 dxgi d3dcompiler)
    lumen_target(lumen_editor_native)
endif()

add_executable(lumen_reconstruct src/reconstruct_main.cpp)
target_link_libraries(lumen_reconstruct PRIVATE lumen_reconstruction)
lumen_target(lumen_reconstruct)

add_executable(lumen_mobile_sim src/mobile_sim_main.cpp)
target_link_libraries(lumen_mobile_sim PRIVATE lumen_adapters)
lumen_target(lumen_mobile_sim)

add_library(lumen_console_support src/console.cpp)
lumen_target(lumen_console_support)
file(TO_CMAKE_PATH "${CMAKE_CURRENT_SOURCE_DIR}" LUMEN_SOURCE_DIR_NORMALIZED)
file(TO_CMAKE_PATH "${CMAKE_CTEST_COMMAND}" LUMEN_CTEST_COMMAND_NORMALIZED)
target_compile_definitions(lumen_console_support PRIVATE
    LUMEN_SOURCE_DIR="${LUMEN_SOURCE_DIR_NORMALIZED}"
    LUMEN_CTEST_COMMAND="${LUMEN_CTEST_COMMAND_NORMALIZED}"
    LUMEN_BUILD_CONFIGURATION="$<CONFIG>")
if(WIN32)
    target_link_libraries(
        lumen_console_support PRIVATE advapi32 ole32 shell32)
endif()

add_executable(lumen src/console_main.cpp)
target_link_libraries(lumen PRIVATE lumen_console_support)
lumen_target(lumen)

include(CTest)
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

    add_executable(lumen_world_tests tests/world_tests.cpp)
    target_link_libraries(lumen_world_tests PRIVATE
        lumen_world lumen_reconstruction lumen_editor_model lumen_adapters)
    lumen_target(lumen_world_tests)
    lumen_register_test(
        NAME world
        SUITE world
        DISPLAY "World and editor behavior"
        COMMAND lumen_world_tests)

    add_executable(lumen_editor_app_tests tests/editor_app_tests.cpp)
    target_link_libraries(lumen_editor_app_tests PRIVATE lumen_editor_app)
    lumen_target(lumen_editor_app_tests)
    lumen_register_test(
        NAME editor_app
        SUITE editor
        DISPLAY "Portable graphical editor application"
        COMMAND lumen_editor_app_tests)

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

    lumen_register_test(
        NAME editor_smoke
        SUITE smoke
        DISPLAY "Portable editor startup"
        COMMAND lumen_editor --snapshot)
    lumen_register_test(
        NAME reconstruction_smoke
        SUITE smoke
        DISPLAY "Room reconstruction"
        COMMAND lumen_reconstruct 30)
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
        "11_console_test_contract|Console scenario selection"
        "12_editor_graphics_preferences|Editor graphics preferences")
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

    add_executable(lumen_console_tests tests/console_tests.cpp)
    target_link_libraries(lumen_console_tests PRIVATE lumen_console_support)
    lumen_target(lumen_console_tests)
    lumen_register_test(
        NAME console_unit
        SUITE cli
        DISPLAY "Interactive console behavior"
        COMMAND lumen_console_tests)

    lumen_register_test(
        NAME console_smoke
        SUITE cli
        DISPLAY "Interactive console startup"
        COMMAND
            "${CMAKE_COMMAND}"
            "-DLUMEN_EXECUTABLE=$<TARGET_FILE:lumen>"
            "-DLUMEN_INPUT_FILE=${CMAKE_CURRENT_SOURCE_DIR}/tests/console_exit.txt"
            -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/console_smoke.cmake")

    file(
        GENERATE
        OUTPUT "${CMAKE_BINARY_DIR}/lumen-tests.tsv"
        CONTENT "${LUMEN_TEST_CATALOG}")
endif()
