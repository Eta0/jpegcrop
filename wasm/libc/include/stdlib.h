/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

#ifndef SHIM_STDLIB_H
#define SHIM_STDLIB_H

#include <stddef.h>

void *malloc(size_t size);
void *calloc(size_t count, size_t size);
void *realloc(void *contents, size_t size);
void free(void *contents);
_Noreturn void exit(int status);

#endif
