# SPDX-FileCopyrightText: 2026 Eta
#
# SPDX-License-Identifier: Zlib

# This file builds the native test of the C library, which runs on the build
# machine. A native program can use the address and undefined behaviour
# sanitizers, and it has a second C library for checking the formatter.
# WebAssembly offers neither.
#
# The files under test are compiled as freestanding code against the library's
# own headers, exactly as for WebAssembly, but with their functions renamed, so
# that malloc becomes shim_malloc and so on. The renaming lets them share one
# program with the host's C library.

if(MSVC)
  message(WARNING
    "The native test of the C library needs GCC or clang, because it compiles "
    "the library as freestanding code. This build directory will be empty.")
  return()
endif()

set(libc "${CMAKE_CURRENT_SOURCE_DIR}/..")

# The sanitizers are used where a program that asks for them can be built,
# which rules out compilers that ship without their run time.
include(CheckCSourceCompiles)
set(sanitizers -fsanitize=address,undefined -fno-sanitize-recover=all)
list(JOIN sanitizers " " CMAKE_REQUIRED_FLAGS)
set(CMAKE_REQUIRED_LINK_OPTIONS ${sanitizers})
check_c_source_compiles("int main(void) { return 0; }" HAVE_SANITIZERS)
unset(CMAKE_REQUIRED_FLAGS)
unset(CMAKE_REQUIRED_LINK_OPTIONS)
if(NOT HAVE_SANITIZERS)
  message(STATUS "The compiler cannot build with sanitizers, so the test runs without them.")
  set(sanitizers "")
endif()

add_library(libc_test_options INTERFACE)
target_compile_features(libc_test_options INTERFACE c_std_11)
target_compile_options(libc_test_options INTERFACE -O1 -g -Wall -Wextra ${sanitizers})
target_link_options(libc_test_options INTERFACE ${sanitizers})

# This target holds the library together with the tests that also go into the
# WebAssembly test module.
add_library(libc_under_test OBJECT
  "${libc}/allocator.c" "${libc}/format.c" "${libc}/string.c"
  allocator_test.c format_test.c)
target_compile_options(libc_under_test PRIVATE -ffreestanding)
target_include_directories(libc_under_test SYSTEM PRIVATE "${libc}/include")
target_compile_definitions(libc_under_test PRIVATE
  TEST_HEAP ALLOCATOR_CHECK
  malloc=shim_malloc calloc=shim_calloc realloc=shim_realloc free=shim_free
  memcpy=shim_memcpy memmove=shim_memmove memset=shim_memset
  memcmp=shim_memcmp strlen=shim_strlen
  snprintf=shim_snprintf vsnprintf=shim_vsnprintf)
target_link_libraries(libc_under_test PRIVATE libc_test_options)

# The table of formats is compiled once more against the host's formatter,
# which tests the expected results in the table themselves. Some of its formats
# are wrong on purpose, and the compiler need not say so.
add_library(host_format_test OBJECT format_test.c)
target_compile_definitions(host_format_test PRIVATE HOST_FORMATTER format_test=host_format_test)
target_compile_options(host_format_test PRIVATE -Wno-format)
target_link_libraries(host_format_test PRIVATE libc_test_options)

add_executable(libc-native-test native.c
  $<TARGET_OBJECTS:libc_under_test> $<TARGET_OBJECTS:host_format_test>)
target_link_libraries(libc-native-test PRIVATE libc_test_options)

add_test(NAME libc-native COMMAND libc-native-test)
set_tests_properties(libc-native PROPERTIES TIMEOUT 1800)
