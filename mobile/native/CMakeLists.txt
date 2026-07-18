cmake_minimum_required(VERSION 3.22)
project(light_engine_capture_native LANGUAGES CXX)

add_library(light_engine_capture SHARED light_capture.cpp)
target_compile_features(light_engine_capture PRIVATE cxx_std_20)
target_include_directories(light_engine_capture PUBLIC .)
