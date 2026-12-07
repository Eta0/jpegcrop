# SPDX-FileCopyrightText: 2026 Eta
#
# SPDX-License-Identifier: Zlib

# This toolchain file makes CMake compile for WebAssembly with clang and
# nothing else. The build uses neither Emscripten nor a WebAssembly system
# root, because wasm/libc supplies the C library.
#
# The compiler has to be a clang with the wasm32 target, and wasm-ld has to
# be installed beside it. The LLVM packages for Linux, macOS and Windows all
# contain both. A clang that is not first on the path can be chosen by
# setting CMAKE_C_COMPILER when the build directory is configured.

set(CMAKE_SYSTEM_NAME Generic)
set(CMAKE_SYSTEM_PROCESSOR wasm32)

if(NOT CMAKE_C_COMPILER)
  set(CMAKE_C_COMPILER clang)
endif()
set(CMAKE_C_COMPILER_TARGET wasm32)

# CMake tests a compiler by linking a program, and that would need a C library
# before this build has produced one. Building a static library is test enough.
# It takes LLVM's archiver, because the host's archiver does not always
# understand WebAssembly objects.
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
find_program(CMAKE_AR NAMES llvm-ar llvm-ar-21 llvm-ar-20 llvm-ar-19 llvm-ar-18 llvm-ar-17 ar)
find_program(CMAKE_RANLIB NAMES llvm-ranlib llvm-ranlib-21 llvm-ranlib-20 llvm-ranlib-19 llvm-ranlib-18 llvm-ranlib-17 ranlib)

# The headers and libraries of the host are of no use to a WebAssembly build,
# so CMake is told not to look there.
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
