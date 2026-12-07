/* SPDX-FileCopyrightText: 1991-2020 Thomas G. Lane, Guido Vollbeding
 * SPDX-FileCopyrightText: 2009-2026 D. R. Commander
 * SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: IJG AND Zlib
 */

/* This file was written by hand from libjpeg-turbo's jconfig.h.in, a
 * template normally filled in by CMake. The values match a default CMake
 * build without SIMD. */

#define JPEG_LIB_VERSION 62

#define LIBJPEG_TURBO_VERSION 3.2.2

#define LIBJPEG_TURBO_VERSION_NUMBER 3002002

#define C_ARITH_CODING_SUPPORTED 1

#define D_ARITH_CODING_SUPPORTED 1

#define MEM_SRCDST_SUPPORTED 1

#ifndef BITS_IN_JSAMPLE
#define BITS_IN_JSAMPLE 8
#endif
