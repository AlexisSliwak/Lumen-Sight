cmake_minimum_required(VERSION 3.22)
project(lumensight_mobile_native LANGUAGES CXX)

add_library(
    light_engine_capture
    SHARED
    ../../../../../native/light_capture.cpp
)
target_compile_features(light_engine_capture PRIVATE cxx_std_20)
target_include_directories(
    light_engine_capture
    PRIVATE
    ../../../../../native
)
