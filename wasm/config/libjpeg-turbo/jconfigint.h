/* SPDX-FileCopyrightText: 1991-2020 Thomas G. Lane, Guido Vollbeding
 * SPDX-FileCopyrightText: 2009-2026 D. R. Commander
 * SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: IJG AND Zlib
 */

/* This file was written by hand from libjpeg-turbo's jconfigint.h.in, a
 * template normally filled in by CMake. The values describe clang targeting
 * wasm32. */

#define BUILD "jpegcrop"

#define HIDDEN __attribute__((visibility("hidden")))

#define INLINE __inline__ __attribute__((always_inline))

/* A WebAssembly instance built without the threads feature runs on one
 * thread, so thread local storage is ordinary static storage. */
#define THREAD_LOCAL

#define PACKAGE_NAME "libjpeg-turbo"

#define VERSION "3.2.2"

#define SIZEOF_SIZE_T 4

#define HAVE_BUILTIN_CTZL

#if defined(__has_attribute)
#if __has_attribute(fallthrough)
#define FALLTHROUGH __attribute__((fallthrough));
#else
#define FALLTHROUGH
#endif
#else
#define FALLTHROUGH
#endif

#ifndef BITS_IN_JSAMPLE
#define BITS_IN_JSAMPLE 8
#endif

#undef C_ARITH_CODING_SUPPORTED
#undef D_ARITH_CODING_SUPPORTED
#undef WITH_SIMD

#if BITS_IN_JSAMPLE == 8

#define C_ARITH_CODING_SUPPORTED 1

#define D_ARITH_CODING_SUPPORTED 1

#define SIMD_ARCHITECTURE NONE

#endif
