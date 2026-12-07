/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* The libraries refer to the functions in this file but never call them in
 * this build. The functions exist only so that the modules link. */

#include <stdio.h>
#include <stdlib.h>

/* libjpeg-turbo's default error handler calls exit. The wrappers replace
 * that handler, so reaching this function means a bug. */
_Noreturn void exit(int status) {
    (void)status;
    __builtin_trap();
}

FILE *const stderr = NULL;

/* The default message handler of libjpeg-turbo prints to stderr. The
 * wrappers replace it as well. */
int fprintf(FILE *stream, const char *format, ...) {
    (void)stream;
    (void)format;
    return 0;
}

/* mozjpeg's file destination shares a source file with its memory
 * destination, and the scan search needs the memory destination. Nothing
 * calls the file destination, but its three output functions below report
 * failure in case something ever does. */
size_t fwrite(const void *data, size_t size, size_t count, FILE *stream) {
    (void)data;
    (void)size;
    (void)count;
    (void)stream;
    return 0;
}

int fflush(FILE *stream) {
    (void)stream;
    return EOF;
}

int ferror(FILE *stream) {
    (void)stream;
    return 1;
}
