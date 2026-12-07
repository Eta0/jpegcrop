/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

#ifndef SHIM_STDIO_H
#define SHIM_STDIO_H

#include <stdarg.h>
#include <stddef.h>

/* The public header of libjpeg-turbo declares entry points that take a FILE
 * pointer, so the type has to exist. Nothing in this build opens a stream. */
typedef struct shim_file FILE;
extern FILE *const stderr;

#define EOF (-1)

int snprintf(char *buffer, size_t size, const char *format, ...);
int vsnprintf(char *buffer, size_t size, const char *format, va_list arguments);
int fprintf(FILE *stream, const char *format, ...);
size_t fwrite(const void *data, size_t size, size_t count, FILE *stream);
int fflush(FILE *stream);
int ferror(FILE *stream);

#endif
