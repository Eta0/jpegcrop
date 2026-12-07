/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file checks snprintf against results written out by hand. The cases use
 * values that format the same where a long has 32 bits and where it has 64, so
 * the file serves the WebAssembly test module and the native test program
 * alike. The native program also compiles the file a second time against the
 * host's C library with HOST_FORMATTER defined, which tests the expected
 * results themselves.
 *
 * The test returns 0 when every case holds, and otherwise the number of the
 * line of the first case that does not. */

#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static char buffer[128];

static int same(const char *expected, int length) {
    size_t expected_length = strlen(expected);

    return length == (int)expected_length && memcmp(buffer, expected, expected_length + 1) == 0;
}

#define CHECK(expected, ...)                                                \
    do {                                                                    \
        if (!same(expected, snprintf(buffer, sizeof(buffer), __VA_ARGS__))) \
            return __LINE__;                                                \
    } while (0)

int format_test(void) {
    /* The message tables of libjpeg-turbo and mozjpeg use these
     * conversions. */
    CHECK("Bogus marker length", "Bogus marker length");
    CHECK(
        "Unsupported JPEG process: SOF type 0x0b",
        "Unsupported JPEG process: SOF type 0x%02x",
        11
    );
    CHECK("   3   12  255 1000", "%4u %4u %4u %4u", 3u, 12u, 255u, 1000u);
    CHECK("  7  -7", "%3d %3d", 7, -7);
    CHECK(
        "JFIF APP0 marker: version 1.02, density 72x72  1",
        "JFIF APP0 marker: version %d.%02d, density %dx%d  %d",
        1,
        2,
        72,
        72,
        1
    );
    CHECK("Copyright (C) 2026, Someone", "%s", "Copyright (C) 2026, Someone");
    CHECK("at marker 0xd9, recovery action 3", "at marker 0x%02x, recovery action %d", 0xd9, 3);
    CHECK("0001 fffe", "%04x %04x", 1u, 0xfffeu);
    CHECK("a b", "%c %c", 'a', 'b');
    CHECK("12 -34", "%i %i", 12, -34);

    /* These cases put signed numbers at their limits. */
    CHECK("0", "%d", 0);
    CHECK("2147483647", "%d", INT_MAX);
    CHECK("-2147483648", "%d", INT_MIN);
    CHECK("2147483647", "%ld", 2147483647L);
    CHECK("-2147483647", "%ld", -2147483647L);
    CHECK("9223372036854775807", "%lld", LLONG_MAX);
    CHECK("-9223372036854775808", "%lld", LLONG_MIN);
    CHECK("-9223372036854775808", "%jd", INTMAX_MIN);
    CHECK("-1", "%hhd", 255);
    CHECK("-32768", "%hd", 32768);
    CHECK("-5", "%zd", (ptrdiff_t)-5);
    CHECK("-5", "%td", (ptrdiff_t)-5);

    /* These cases write unsigned numbers in the three bases. */
    CHECK("4294967295", "%u", UINT_MAX);
    CHECK("4000000000", "%lu", 4000000000UL);
    CHECK("4000000000", "%zu", (size_t)4000000000u);
    CHECK("18446744073709551615", "%llu", ULLONG_MAX);
    CHECK("1777777777777777777777", "%llo", ULLONG_MAX);
    CHECK("ffffffffffffffff", "%jx", UINTMAX_MAX);
    CHECK("DEADBEEF", "%X", 0xdeadbeefu);
    CHECK("255", "%hhu", 0x1ff);
    CHECK("17", "%o", 15u);

    /* These cases cover the flags and the width. */
    CHECK("[   42]", "[%5d]", 42);
    CHECK("[42   ]", "[%-5d]", 42);
    CHECK("[00042]", "[%05d]", 42);
    CHECK("[-0042]", "[%05d]", -42);
    CHECK("[42   ]", "[%-05d]", 42);
    CHECK("[+42]", "[%+d]", 42);
    CHECK("[ 42]", "[% d]", 42);
    CHECK("[+42]", "[%+ d]", 42);
    CHECK("[-42]", "[% d]", -42);
    CHECK("[  +42]", "[%+5d]", 42);
    CHECK("[+0042]", "[%+05d]", 42);
    CHECK("[0x2a]", "[%#x]", 42u);
    CHECK("[0X2A]", "[%#X]", 42u);
    CHECK("[0]", "[%#x]", 0u);
    CHECK("[052]", "[%#o]", 42u);
    CHECK("[0]", "[%#o]", 0u);
    CHECK("[0x002a]", "[%#06x]", 42u);
    CHECK("[  0x2a]", "[%#6x]", 42u);
    CHECK("[   42]", "[%*d]", 5, 42);
    CHECK("[42   ]", "[%*d]", -5, 42);

    /* These cases cover the precision. */
    CHECK("[00042]", "[%.5d]", 42);
    CHECK("[-00042]", "[%.5d]", -42);
    CHECK("[  00042]", "[%7.5d]", 42);
    CHECK("[00042  ]", "[%-7.5d]", 42);
    CHECK("[  00042]", "[%07.5d]", 42);
    CHECK("[]", "[%.0d]", 0);
    CHECK("[]", "[%.d]", 0);
    CHECK("[1]", "[%.0d]", 1);
    CHECK("[ ]", "[%1.0d]", 0);
    CHECK("[+]", "[%+.0d]", 0);
    CHECK("[]", "[%.0x]", 0u);
    CHECK("[]", "[%#.0x]", 0u);
    CHECK("[0]", "[%#.0o]", 0u);
    CHECK("[00042]", "[%.*d]", 5, 42);
    CHECK("[42]", "[%.*d]", -1, 42);
    CHECK("[0052]", "[%#.4o]", 42u);
    CHECK("[0x002a]", "[%#.4x]", 42u);

    /* These cases format text. */
    CHECK("[abc]", "[%s]", "abc");
    CHECK("[  abc]", "[%5s]", "abc");
    CHECK("[abc  ]", "[%-5s]", "abc");
    CHECK("[ab]", "[%.2s]", "abc");
    CHECK("[   ab]", "[%5.2s]", "abc");
    CHECK("[abc]", "[%.9s]", "abc");
    CHECK("[]", "[%.0s]", "abc");
    CHECK("[ab]", "[%.*s]", 2, "abc");
    CHECK("[]", "[%s]", "");
    CHECK("[  x]", "[%3c]", 'x');
    CHECK("[x  ]", "[%-3c]", 'x');
    CHECK("100%", "%d%%", 100);
    CHECK("[0x1000]", "[%p]", (void *)(uintptr_t)0x1000);

#ifndef HOST_FORMATTER
    /* What follows is left open by the C standard, so these cases describe
     * this formatter only. A missing text is written as a word. An
     * unsupported conversion ends the formatting, and the rest of the format
     * appears as it was written. */
    CHECK("[(null)]", "[%s]", (const char *)NULL);
    CHECK("1 %f %d", "%d %f %d", 1);
    CHECK("1 %5.2Lf", "%d %5.2Lf", 1);
    CHECK("%ls", "%ls");
    CHECK("%n", "%n");
    CHECK("%q", "%q");
    CHECK("50%", "50%");
    CHECK("%-5", "%-5");
    CHECK("%l", "%l");
#endif

    /* The return value is the length of the whole result, and the buffer
     * gets as much of it as fits, always with a terminator. */
    memset(buffer, '#', sizeof(buffer));
    if (snprintf(buffer, 6, "%d", 1234567890) != 10) {
        return __LINE__;
    }
    if (memcmp(buffer, "12345\0#", 7) != 0) {
        return __LINE__;
    }
    if (snprintf(buffer, 1, "%s", "abc") != 3) {
        return __LINE__;
    }
    if (buffer[0] != '\0' || buffer[1] != '2') {
        return __LINE__;
    }
    if (snprintf(buffer, 0, "%s", "abc") != 3) {
        return __LINE__;
    }
    if (buffer[0] != '\0') {
        return __LINE__;
    }
    if (snprintf(NULL, 0, "%08d", 5) != 8) {
        return __LINE__;
    }
    if (snprintf(buffer, 4, "abc") != 3 || buffer[3] != '\0') {
        return __LINE__;
    }
    if (snprintf(buffer, 3, "abc") != 3 || memcmp(buffer, "ab", 3) != 0) {
        return __LINE__;
    }

    return 0;
}
