cmake_minimum_required(VERSION 3.22)

project(lumen_sight
    VERSION 0.5.0
    DESCRIPTION "Continuous spatial twin and deterministic visibility simulator"
    LANGUAGES CXX)

option(LUMEN_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(LUMEN_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
option(
    LUMEN_STATIC_MINGW_RUNTIME
    "Statically link the MinGW GCC runtimes to avoid PATH-dependent DLL conflicts"
    ON)

function(lumen_target target)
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

add_library(lumen_visibility INTERFACE)
target_link_libraries(lumen_visibility INTERFACE lumen_core lumen_world)

add_library(lumen_sim_support src/scenario.cpp)
target_link_libraries(lumen_sim_support PUBLIC
    lumen_visibility lumen_reconstruction lumen_adapters lumen_editor_model)
lumen_target(lumen_sim_support)

add_executable(lumen_sim src/main.cpp)
target_link_libraries(lumen_sim PRIVATE lumen_sim_support)
lumen_target(lumen_sim)

add_executable(lumen_editor src/editor_main.cpp)
target_link_libraries(lumen_editor PRIVATE lumen_editor_model)
lumen_target(lumen_editor)

if(WIN32)
    add_executable(lumen_editor_native WIN32 src/editor_win32.cpp)
    target_link_libraries(
        lumen_editor_native PRIVATE
            lumen_editor_model lumen_visibility
            user32 gdi32 msimg32 dwmapi ole32 shell32)
    lumen_target(lumen_editor_native)
endif()

add_executable(lumen_reconstruct src/reconstruct_main.cpp)
target_link_libraries(lumen_reconstruct PRIVATE lumen_reconstruction)
lumen_target(lumen_reconstruct)

add_executable(lumen_mobile_sim src/mobile_sim_main.cpp)
target_link_libraries(lumen_mobile_sim PRIVATE lumen_adapters)
lumen_target(lumen_mobile_sim)

include(CTest)
if(BUILD_TESTING)
    add_executable(lumen_unit_tests tests/unit_tests.cpp)
    target_link_libraries(lumen_unit_tests PRIVATE lumen_core)
    lumen_target(lumen_unit_tests)
    add_test(NAME unit COMMAND lumen_unit_tests)

    add_executable(lumen_world_tests tests/world_tests.cpp)
    target_link_libraries(lumen_world_tests PRIVATE
        lumen_world lumen_reconstruction lumen_editor_model lumen_adapters)
    lumen_target(lumen_world_tests)
    add_test(NAME world COMMAND lumen_world_tests)

    add_test(NAME editor_smoke COMMAND lumen_editor --snapshot)
    add_test(NAME reconstruction_smoke COMMAND lumen_reconstruct 30)
    add_test(NAME mobile_capture_smoke COMMAND lumen_mobile_sim)

    foreach(scenario
            01_hysteresis
            02_dynamic_door
            03_multicamera_reflection
            04_posture_policy
            05_continuous_space
            06_patch_policy
            07_editor_mesh_tools
            08_person_zone_visibility)
        add_test(
            NAME scenario_${scenario}
            COMMAND lumen_sim
                "${CMAKE_CURRENT_SOURCE_DIR}/scenarios/${scenario}.sim"
                --quiet)
    endforeach()
endif()
