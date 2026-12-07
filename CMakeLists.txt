# SPDX-FileCopyrightText: 2026 Eta
#
# SPDX-License-Identifier: Zlib

# This project has two kinds of build, and each build directory is one kind or
# the other, depending on its compiler. A build configured with the toolchain
# file cmake/wasm32-freestanding.cmake compiles the site's WebAssembly modules.
# A build configured for the host compiles the native test of the C library in
# wasm/libc, because that test needs sanitizers and WebAssembly has none.
# CMakePresets.json has a preset for each kind.

cmake_minimum_required(VERSION 3.24)
project(jpegcrop LANGUAGES C)

enable_testing()

if(CMAKE_SYSTEM_PROCESSOR STREQUAL "wasm32")
  add_subdirectory(wasm)
else()
  message(STATUS
    "This build is for the native test of the C library. "
    "The WebAssembly modules are built with the preset called wasm.")
  add_subdirectory(wasm/libc/test)
endif()
