/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file is a formatter with the integer, character and string conversions
 * of standard C, behind vsnprintf and snprintf.
 *
 * A conversion has the form
 *
 *   % flags width .precision length letter
 *
 * The flags are - + space # and 0. The width and the precision are numbers,
 * or a star that takes the number from the arguments. The lengths are hh, h,
 * l, ll, j, z and t. The letters are d, i, u, o, x, X, c, s and p, and %%
 * writes a percent sign.
 *
 * Floating point conversions, wide characters and %n are left out. The size
 * of the argument of an unknown conversion cannot be known, so nothing after
 * such a conversion can be formatted safely. Formatting stops there and the
 * rest of the format string is copied to the output as it is, which shows in
 * the result what was not understood. */

#include <limits.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

struct output {
    char *buffer;
    size_t size;
    /* This is how many characters the whole result has so far. Only those that
     * fit the buffer are stored. */
    size_t length;
};

static void put(struct output *out, char character) {
    if (out->length + 1 < out->size) {
        out->buffer[out->length] = character;
    }
    out->length++;
}

static void put_repeated(struct output *out, char character, size_t count) {
    while (count-- > 0) {
        put(out, character);
    }
}

static void put_text(struct output *out, const char *text, size_t count) {
    for (size_t i = 0; i < count; i++) {
        put(out, text[i]);
    }
}

enum length {
    LENGTH_DEFAULT,
    LENGTH_CHAR,
    LENGTH_SHORT,
    LENGTH_LONG,
    LENGTH_LONG_LONG,
    LENGTH_INTMAX,
    LENGTH_SIZE,
    LENGTH_PTRDIFF
};

struct conversion {
    int left;
    int plus;
    int space;
    int alternate;
    int zero;
    size_t width;
    int has_precision;
    size_t precision;
    enum length length;
};

/* Read a decimal number from the format. A number too large for an int
 * stops at the largest int. */
static size_t read_number(const char **cursor) {
    int value = 0;

    while (**cursor >= '0' && **cursor <= '9') {
        int digit = *(*cursor)++ - '0';

        value = value > (INT_MAX - digit) / 10 ? INT_MAX : value * 10 + digit;
    }
    return (size_t)value;
}

static intmax_t signed_argument(va_list *arguments, enum length length) {
    switch (length) {
        case LENGTH_CHAR:
            return (signed char)va_arg(*arguments, int);
        case LENGTH_SHORT:
            return (short)va_arg(*arguments, int);
        case LENGTH_LONG:
            return va_arg(*arguments, long);
        case LENGTH_LONG_LONG:
            return va_arg(*arguments, long long);
        case LENGTH_INTMAX:
            return va_arg(*arguments, intmax_t);
        case LENGTH_SIZE:
            return va_arg(*arguments, ptrdiff_t);
        case LENGTH_PTRDIFF:
            return va_arg(*arguments, ptrdiff_t);
        default:
            return va_arg(*arguments, int);
    }
}

static uintmax_t unsigned_argument(va_list *arguments, enum length length) {
    switch (length) {
        case LENGTH_CHAR:
            return (unsigned char)va_arg(*arguments, unsigned int);
        case LENGTH_SHORT:
            return (unsigned short)va_arg(*arguments, unsigned int);
        case LENGTH_LONG:
            return va_arg(*arguments, unsigned long);
        case LENGTH_LONG_LONG:
            return va_arg(*arguments, unsigned long long);
        case LENGTH_INTMAX:
            return va_arg(*arguments, uintmax_t);
        case LENGTH_SIZE:
            return va_arg(*arguments, size_t);
        case LENGTH_PTRDIFF:
            return va_arg(*arguments, size_t);
        default:
            return va_arg(*arguments, unsigned int);
    }
}

/* Write a number. The sign is a character to put in front, or 0 for none.
 * The prefix is the text requested by the # flag, or an empty string. */
static void put_integer(
    struct output *out,
    const struct conversion *spec,
    uintmax_t magnitude,
    char sign,
    const char *prefix,
    unsigned base,
    int uppercase
) {
    const char *digit_characters = uppercase ? "0123456789ABCDEF" : "0123456789abcdef";
    /* Three bits make one octal digit, which is the longest form. */
    char digits[sizeof(uintmax_t) * CHAR_BIT / 3 + 1];
    size_t digit_count = 0;
    size_t prefix_length = 0;
    size_t zeros;
    size_t written;
    size_t padding;

    while (magnitude != 0) {
        digits[digit_count++] = digit_characters[magnitude % base];
        magnitude /= base;
    }
    while (prefix[prefix_length] != '\0') {
        prefix_length++;
    }

    /* The precision is the least number of digits. Without one a number has
     * at least one digit, so that zero is written as 0. */
    zeros = spec->has_precision ? spec->precision : 1;
    zeros = zeros > digit_count ? zeros - digit_count : 0;
    /* In octal the # flag asks for a leading zero. Any zeros from the
     * precision already supply it. */
    if (spec->alternate && base == 8 && zeros == 0) {
        zeros = 1;
    }

    written = (sign != 0 ? 1 : 0) + prefix_length + zeros + digit_count;
    padding = spec->width > written ? spec->width - written : 0;
    /* The 0 flag fills the width with zeros after the sign and the prefix. A
     * precision or the - flag overrides it. */
    if (spec->zero && !spec->left && !spec->has_precision) {
        zeros += padding;
        padding = 0;
    }

    if (!spec->left) {
        put_repeated(out, ' ', padding);
    }
    if (sign != 0) {
        put(out, sign);
    }
    put_text(out, prefix, prefix_length);
    put_repeated(out, '0', zeros);
    while (digit_count > 0) {
        put(out, digits[--digit_count]);
    }
    if (spec->left) {
        put_repeated(out, ' ', padding);
    }
}

static void
put_padded(struct output *out, const struct conversion *spec, const char *text, size_t count) {
    size_t padding = spec->width > count ? spec->width - count : 0;

    if (!spec->left) {
        put_repeated(out, ' ', padding);
    }
    put_text(out, text, count);
    if (spec->left) {
        put_repeated(out, ' ', padding);
    }
}

/* Format one conversion, given its letter. The result is 0 for an
 * unsupported conversion. */
static int
put_conversion(struct output *out, const struct conversion *spec, char letter, va_list *arguments) {
    switch (letter) {
        case 'd':
        case 'i': {
            intmax_t value = signed_argument(arguments, spec->length);
            uintmax_t magnitude = value < 0 ? (uintmax_t)0 - (uintmax_t)value : (uintmax_t)value;
            char sign = value < 0 ? '-' : spec->plus ? '+' : spec->space ? ' ' : 0;

            put_integer(out, spec, magnitude, sign, "", 10, 0);
            return 1;
        }
        case 'u':
            put_integer(out, spec, unsigned_argument(arguments, spec->length), 0, "", 10, 0);
            return 1;
        case 'o':
            put_integer(out, spec, unsigned_argument(arguments, spec->length), 0, "", 8, 0);
            return 1;
        case 'x':
        case 'X': {
            uintmax_t value = unsigned_argument(arguments, spec->length);
            const char *prefix = !spec->alternate || value == 0 ? "" : letter == 'x' ? "0x" : "0X";

            put_integer(out, spec, value, 0, prefix, 16, letter == 'X');
            return 1;
        }
        case 'p':
            if (spec->length != LENGTH_DEFAULT) {
                return 0;
            }
            put_integer(out, spec, (uintptr_t)va_arg(*arguments, void *), 0, "0x", 16, 0);
            return 1;
        case 'c': {
            char character;

            if (spec->length != LENGTH_DEFAULT) {
                return 0;
            }
            character = (char)(unsigned char)va_arg(*arguments, int);
            put_padded(out, spec, &character, 1);
            return 1;
        }
        case 's': {
            const char *text;
            size_t count = 0;

            if (spec->length != LENGTH_DEFAULT) {
                return 0;
            }
            text = va_arg(*arguments, const char *);
            if (text == NULL) {
                text = "(null)";
            }
            /* The precision is the most characters to take, and the text need not
             * be terminated when it has that many. */
            while ((!spec->has_precision || count < spec->precision) && text[count] != '\0') {
                count++;
            }
            put_padded(out, spec, text, count);
            return 1;
        }
        case '%':
            put(out, '%');
            return 1;
        default:
            return 0;
    }
}

int vsnprintf(char *buffer, size_t size, const char *format, va_list arguments) {
    struct output out = {buffer, size, 0};
    const char *cursor = format;
    va_list remaining;

    /* A va_list that arrived as a parameter cannot portably be passed on by
     * address, and a copy can. */
    va_copy(remaining, arguments);

    while (*cursor != '\0') {
        struct conversion spec = {0};
        const char *start = cursor;

        if (*cursor != '%') {
            put(&out, *cursor++);
            continue;
        }
        cursor++;

        for (;; cursor++) {
            if (*cursor == '-') {
                spec.left = 1;
            } else if (*cursor == '+') {
                spec.plus = 1;
            } else if (*cursor == ' ') {
                spec.space = 1;
            } else if (*cursor == '#') {
                spec.alternate = 1;
            } else if (*cursor == '0') {
                spec.zero = 1;
            } else {
                break;
            }
        }

        if (*cursor == '*') {
            /* A negative width from the arguments means the - flag and a width. */
            int width = va_arg(remaining, int);

            cursor++;
            if (width < 0) {
                spec.left = 1;
            }
            spec.width = width < 0 ? (size_t)0 - (size_t)width : (size_t)width;
        } else {
            spec.width = read_number(&cursor);
        }

        if (*cursor == '.') {
            cursor++;
            if (*cursor == '*') {
                /* A negative precision from the arguments means none. */
                int precision = va_arg(remaining, int);

                cursor++;
                spec.has_precision = precision >= 0;
                spec.precision = precision >= 0 ? (size_t)precision : 0;
            } else {
                spec.has_precision = 1;
                spec.precision = read_number(&cursor);
            }
        }

        switch (*cursor) {
            case 'h':
                cursor++;
                spec.length = LENGTH_SHORT;
                if (*cursor == 'h') {
                    cursor++;
                    spec.length = LENGTH_CHAR;
                }
                break;
            case 'l':
                cursor++;
                spec.length = LENGTH_LONG;
                if (*cursor == 'l') {
                    cursor++;
                    spec.length = LENGTH_LONG_LONG;
                }
                break;
            case 'j':
                cursor++;
                spec.length = LENGTH_INTMAX;
                break;
            case 'z':
                cursor++;
                spec.length = LENGTH_SIZE;
                break;
            case 't':
                cursor++;
                spec.length = LENGTH_PTRDIFF;
                break;
            default:
                break;
        }

        if (!put_conversion(&out, &spec, *cursor, &remaining)) {
            for (cursor = start; *cursor != '\0'; cursor++) {
                put(&out, *cursor);
            }
            break;
        }
        cursor++;
    }

    va_end(remaining);
    if (size > 0) {
        buffer[out.length < size ? out.length : size - 1] = '\0';
    }
    /* The result has to fit an int. A longer one is reported as an error,
     * as POSIX requires. */
    return out.length > (size_t)INT_MAX ? -1 : (int)out.length;
}

int snprintf(char *buffer, size_t size, const char *format, ...) {
    va_list arguments;
    int length;

    va_start(arguments, format);
    length = vsnprintf(buffer, size, format, arguments);
    va_end(arguments);
    return length;
}
