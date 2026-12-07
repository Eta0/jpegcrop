# SPDX-FileCopyrightText: 2026 Eta
#
# SPDX-License-Identifier: Zlib

# This file builds the three WebAssembly modules of the project. The module
# site/jpegcrop.wasm does the crop and is built from libjpeg-turbo. The
# module site/jpegopt.wasm repacks the cropped data for size and is built
# from mozjpeg. The module test/libc-test.wasm holds the C library in libc
# together with its tests, and node runs it through test/libc.test.mjs.
#
# Each module is copied into the source tree after it is linked, because the
# repository keeps the built modules beside the code that loads them.

include(FetchContent)

# Each library's source is downloaded at a pinned commit, and the modules in
# the repository were built from these same commits. To build from a tree
# already on disk, set FETCHCONTENT_SOURCE_DIR_LIBJPEG_TURBO or
# FETCHCONTENT_SOURCE_DIR_MOZJPEG to its path, and that library is not
# downloaded. SOURCE_SUBDIR points at a directory without a CMakeLists.txt,
# which keeps CMake from running the libraries' own builds.
FetchContent_Declare(libjpeg_turbo
  URL https://github.com/libjpeg-turbo/libjpeg-turbo/archive/33a062fc202a30aa32aaeee9debc9e4143f70716.zip
  DOWNLOAD_EXTRACT_TIMESTAMP TRUE
  SOURCE_SUBDIR not-configured-by-cmake)
FetchContent_Declare(mozjpeg
  URL https://github.com/mozilla/mozjpeg/archive/08265790774cd0714832c9e675522acbe5581437.zip
  DOWNLOAD_EXTRACT_TIMESTAMP TRUE
  SOURCE_SUBDIR not-configured-by-cmake)
FetchContent_MakeAvailable(libjpeg_turbo mozjpeg)

foreach(witness "${libjpeg_turbo_SOURCE_DIR}/src/transupp.c" "${mozjpeg_SOURCE_DIR}/jcext.c")
  if(NOT EXISTS "${witness}")
    message(FATAL_ERROR "The library sources are incomplete, because ${witness} is missing.")
  endif()
endforeach()

# These options apply to every source file. The bulk memory feature turns
# memcpy and memset into single instructions, and every browser has shipped it
# since 2021. The two definitions keep the libraries from calling getenv and
# putenv, which are missing from the C library here.
add_library(wasm_options INTERFACE)
target_compile_options(wasm_options INTERFACE
  -O2 -ffreestanding -nostdlib -mbulk-memory
  -fvisibility=hidden -ffunction-sections -fdata-sections)
target_compile_definitions(wasm_options INTERFACE NO_GETENV NO_PUTENV)
target_include_directories(wasm_options SYSTEM INTERFACE "${CMAKE_CURRENT_SOURCE_DIR}/libc/include")

# A module has no main function and exports the functions that are marked
# for export in its source. Placing the stack below the static data makes a
# stack overflow trap instead of overwriting that data.
target_link_options(wasm_options INTERFACE
  -nostdlib
  LINKER:--no-entry LINKER:--gc-sections LINKER:--stack-first
  LINKER:-z,stack-size=1048576)

# Compiler warnings are enabled for this project's code only. The two libraries
# are compiled without them.
set(own_warnings -Wall -Wextra)

# Give a module its file name and copy it into the source tree once linked.
function(finish_module target directory)
  set_target_properties(${target} PROPERTIES SUFFIX ".wasm")
  target_link_libraries(${target} PRIVATE wasm_options)
  add_custom_command(TARGET ${target} POST_BUILD
    COMMAND "${CMAKE_COMMAND}" -E copy "$<TARGET_FILE:${target}>" "${directory}/${target}.wasm"
    COMMENT "Copying ${target}.wasm to ${directory}"
    VERBATIM)
endfunction()


# The C library

set(libc_sources libc/allocator.c libc/format.c libc/string.c libc/stubs.c)
set_source_files_properties(${libc_sources} jpegcrop.c jpegopt.c
  libc/test/allocator_test.c libc/test/format_test.c libc/test/exports.c
  PROPERTIES COMPILE_OPTIONS "${own_warnings}")

# The test module holds the library, built with its heap checking function
# included, and the tests that call that function. It leaves out the stubs
# because nothing in it refers to them.
add_executable(libc-test
  libc/allocator.c libc/format.c libc/string.c
  libc/test/allocator_test.c libc/test/format_test.c libc/test/exports.c)
target_compile_definitions(libc-test PRIVATE ALLOCATOR_CHECK)
finish_module(libc-test "${PROJECT_SOURCE_DIR}/test")


# The crop module, from libjpeg-turbo

# This list follows the default library sources in libjpeg-turbo's own
# CMakeLists.txt, minus the data source and destination for files. The
# arithmetic coder and jpegtran's transform module are added at the end.
# libjpeg-turbo compiles some sources once per sample size, through the small
# files in its wrapper directory.
set(turbo_sources
  jcapimin.c wrapper/jcapistd-8.c wrapper/jcapistd-12.c wrapper/jcapistd-16.c
  wrapper/jccoefct-8.c wrapper/jccoefct-12.c
  wrapper/jccolor-8.c wrapper/jccolor-12.c wrapper/jccolor-16.c
  wrapper/jcdctmgr-8.c wrapper/jcdctmgr-12.c
  wrapper/jcdiffct-8.c wrapper/jcdiffct-12.c wrapper/jcdiffct-16.c
  jchuff.c jcicc.c jcinit.c jclhuff.c
  wrapper/jclossls-8.c wrapper/jclossls-12.c wrapper/jclossls-16.c
  wrapper/jcmainct-8.c wrapper/jcmainct-12.c wrapper/jcmainct-16.c
  jcmarker.c jcmaster.c jcomapi.c jcparam.c jcphuff.c
  wrapper/jcprepct-8.c wrapper/jcprepct-12.c wrapper/jcprepct-16.c
  wrapper/jcsample-8.c wrapper/jcsample-12.c wrapper/jcsample-16.c
  jctrans.c jdapimin.c
  wrapper/jdapistd-8.c wrapper/jdapistd-12.c wrapper/jdapistd-16.c
  wrapper/jdcoefct-8.c wrapper/jdcoefct-12.c
  wrapper/jdcolor-8.c wrapper/jdcolor-12.c wrapper/jdcolor-16.c
  wrapper/jddctmgr-8.c wrapper/jddctmgr-12.c
  wrapper/jddiffct-8.c wrapper/jddiffct-12.c wrapper/jddiffct-16.c
  jdhuff.c jdicc.c jdinput.c jdlhuff.c
  wrapper/jdlossls-8.c wrapper/jdlossls-12.c wrapper/jdlossls-16.c
  wrapper/jdmainct-8.c wrapper/jdmainct-12.c wrapper/jdmainct-16.c
  jdmarker.c jdmaster.c
  wrapper/jdmerge-8.c wrapper/jdmerge-12.c
  jdphuff.c
  wrapper/jdpostct-8.c wrapper/jdpostct-12.c wrapper/jdpostct-16.c
  wrapper/jdsample-8.c wrapper/jdsample-12.c wrapper/jdsample-16.c
  jdtrans.c jerror.c jfdctflt.c
  wrapper/jfdctfst-8.c wrapper/jfdctfst-12.c
  wrapper/jfdctint-8.c wrapper/jfdctint-12.c
  wrapper/jidctflt-8.c wrapper/jidctflt-12.c
  wrapper/jidctfst-8.c wrapper/jidctfst-12.c
  wrapper/jidctint-8.c wrapper/jidctint-12.c
  wrapper/jidctred-8.c wrapper/jidctred-12.c
  jmemmgr.c jmemnobs.c jpeg_nbits.c
  wrapper/jquant1-8.c wrapper/jquant1-12.c
  wrapper/jquant2-8.c wrapper/jquant2-12.c
  wrapper/jutils-8.c wrapper/jutils-12.c wrapper/jutils-16.c
  jaricom.c jcarith.c jdarith.c
  transupp.c)
list(TRANSFORM turbo_sources PREPEND "${libjpeg_turbo_SOURCE_DIR}/src/")

add_executable(jpegcrop ${turbo_sources} ${libc_sources} jpegcrop.c)
# The headers in config replace the ones normally generated by libjpeg-turbo's
# build.
target_include_directories(jpegcrop PRIVATE
  config/libjpeg-turbo "${libjpeg_turbo_SOURCE_DIR}/src" "${CMAKE_CURRENT_SOURCE_DIR}")
finish_module(jpegcrop "${PROJECT_SOURCE_DIR}/site")


# The optimizer module, from mozjpeg

# This is the part of mozjpeg that reads coefficients and writes them back.
# Leaving out the files that compress and decompress pixels also leaves out
# their calls into the math library, which is missing from the C library here.
set(mozjpeg_sources
  jcapimin.c jcext.c jchuff.c jcmarker.c jcmaster.c jcomapi.c jcparam.c
  jcphuff.c jctrans.c
  jdapimin.c jdatadst.c jdhuff.c jdinput.c jdmarker.c jdphuff.c jdtrans.c
  jdarith.c jaricom.c
  jerror.c jmemmgr.c jmemnobs.c jpeg_nbits.c
  jdcoefct.c jutils.c)
list(TRANSFORM mozjpeg_sources PREPEND "${mozjpeg_SOURCE_DIR}/")

# The mozjpeg tree has no wrapper files for the sample sizes. Its own build
# compiles these two sources a second time for 12 bit samples by defining
# the size, and an object library does the same here.
add_library(mozjpeg_12_bit OBJECT
  "${mozjpeg_SOURCE_DIR}/jdcoefct.c" "${mozjpeg_SOURCE_DIR}/jutils.c")
target_compile_definitions(mozjpeg_12_bit PRIVATE BITS_IN_JSAMPLE=12)
target_include_directories(mozjpeg_12_bit PRIVATE config/mozjpeg "${mozjpeg_SOURCE_DIR}")
target_link_libraries(mozjpeg_12_bit PRIVATE wasm_options)

add_executable(jpegopt ${mozjpeg_sources} $<TARGET_OBJECTS:mozjpeg_12_bit> ${libc_sources} jpegopt.c)
target_include_directories(jpegopt PRIVATE
  config/mozjpeg "${mozjpeg_SOURCE_DIR}" "${CMAKE_CURRENT_SOURCE_DIR}")
finish_module(jpegopt "${PROJECT_SOURCE_DIR}/site")


# The node tests

# The tests load the modules from the source tree, where the build has just
# copied them. Each test also runs without a build, against the modules kept in
# the repository, when node is given its file.
find_program(NODE_EXECUTABLE NAMES node nodejs)
if(NODE_EXECUTABLE)
  foreach(name selection crop zip presets libc)
    add_test(NAME ${name}
      COMMAND "${NODE_EXECUTABLE}" "${PROJECT_SOURCE_DIR}/test/${name}.test.mjs"
      WORKING_DIRECTORY "${PROJECT_SOURCE_DIR}")
  endforeach()
else()
  message(STATUS "node was not found, so this build directory has no tests.")
endif()
