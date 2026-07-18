cmake_minimum_required(VERSION 3.22)

project(lumen_sight
    VERSION 0.1.0
    DESCRIPTION "Deterministic visibility-driven smart-lighting simulator"
    LANGUAGES CXX)

option(LUMEN_ENABLE_SANITIZERS "Enable AddressSanitizer and UndefinedBehaviorSanitizer" OFF)
option(LUMEN_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)

add_library(lumen_core
    src/engine.cpp
    src/scenario.cpp)
target_include_directories(lumen_core PUBLIC include)
target_compile_features(lumen_core PUBLIC cxx_std_20)

if(MSVC)
    target_compile_options(lumen_core PRIVATE /W4 /permissive-)
    if(LUMEN_WARNINGS_AS_ERRORS)
        target_compile_options(lumen_core PRIVATE /WX)
    endif()
else()
    target_compile_options(lumen_core PRIVATE
        -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
    if(LUMEN_WARNINGS_AS_ERRORS)
        target_compile_options(lumen_core PRIVATE -Werror)
    endif()
    if(LUMEN_ENABLE_SANITIZERS)
        target_compile_options(lumen_core PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
        target_link_options(lumen_core PRIVATE -fsanitize=address,undefined)
    endif()
endif()

add_executable(lumen_sim src/main.cpp)
target_link_libraries(lumen_sim PRIVATE lumen_core)

include(CTest)
if(BUILD_TESTING)
    add_executable(lumen_unit_tests tests/unit_tests.cpp)
    target_link_libraries(lumen_unit_tests PRIVATE lumen_core)
    add_test(NAME unit COMMAND lumen_unit_tests)

    foreach(scenario
            01_hysteresis
            02_dynamic_door
            03_multicamera_reflection
            04_posture_policy)
        add_test(
            NAME scenario_${scenario}
            COMMAND lumen_sim
                "${CMAKE_CURRENT_SOURCE_DIR}/scenarios/${scenario}.sim"
                --quiet)
    endforeach()
endif()

