/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* These are the memory and string functions called by libjpeg-turbo,
 * mozjpeg and the wrappers. */

#include <stddef.h>
#include <string.h>

/* The build enables the bulk memory feature of WebAssembly, so the compiler
 * lowers these three builtins to memory.copy and memory.fill instructions
 * instead of calls back into the functions being defined. */

void *memcpy(void *destination, const void *source, size_t count) {
    return __builtin_memcpy(destination, source, count);
}

void *memmove(void *destination, const void *source, size_t count) {
    return __builtin_memmove(destination, source, count);
}

void *memset(void *destination, int value, size_t count) {
    return __builtin_memset(destination, value, count);
}

int memcmp(const void *left, const void *right, size_t count) {
    const unsigned char *a = left;
    const unsigned char *b = right;

    for (size_t i = 0; i < count; i++) {
        if (a[i] != b[i]) {
            return a[i] < b[i] ? -1 : 1;
        }
    }
    return 0;
}

size_t strlen(const char *text) {
    size_t length = 0;

    while (text[length] != '\0') {
        length++;
    }
    return length;
}
