/* SPDX-FileCopyrightText: 1991-2020 Thomas G. Lane, Guido Vollbeding
 * SPDX-FileCopyrightText: 2009-2024 D. R. Commander
 * SPDX-FileCopyrightText: 2014 Mozilla Corporation
 * SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: IJG AND Zlib
 */

/* This file was written by hand from mozjpeg's jconfig.h.in, a template
 * normally filled in by CMake. The values match a CMake build without SIMD
 * and without the arithmetic encoder. That encoder is the one file on the
 * transcoding path that needs the math library, and the module never writes
 * arithmetic coding, because browsers cannot display it. */

#define JPEG_LIB_VERSION 62

#define LIBJPEG_TURBO_VERSION 5.0.0

#define LIBJPEG_TURBO_VERSION_NUMBER 5000000

#define D_ARITH_CODING_SUPPORTED 1

#define MEM_SRCDST_SUPPORTED 1

#ifndef BITS_IN_JSAMPLE
#define BITS_IN_JSAMPLE 8
#endif
