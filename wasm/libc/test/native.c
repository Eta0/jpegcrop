/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This program tests the C library of the WebAssembly modules natively, on the
 * build machine, where sanitizers and a second C library are at hand. The
 * CMakeLists.txt beside this file builds it.
 *
 * The files under test are compiled with their functions renamed, malloc to
 * shim_malloc and so on, which lets them live in one program with the
 * host's C library. The allocator gets its memory from an arena owned by
 * this file, through the three functions required by TEST_HEAP. */

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void *shim_malloc(size_t size);
void shim_free(void *contents);
int shim_vsnprintf(char *buffer, size_t size, const char *format, va_list arguments);

int allocator_test(uint32_t seed, uint32_t steps);
int allocator_joins_free_memory(void);
int allocator_refuses_the_impossible(void);
int allocator_grows_in_place(void);
int allocator_check(void);
size_t allocator_heap_size(void);
int format_test(void);
int host_format_test(void);

/* The arena that stands in for the memory of a module */

#define ARENA_PAGE ((size_t)4096)
#define ARENA_SIZE ((size_t)1 << 30)

static unsigned char *arena;
static size_t arena_in_use;
static size_t arena_limit = ARENA_SIZE;

/* The region starts at an odd address inside the arena, so that the
 * allocator has to do its own rounding. */
uintptr_t test_region_start(void) {
    return (uintptr_t)arena + 13;
}

uintptr_t test_region_end(void) {
    return (uintptr_t)arena + arena_in_use;
}

int test_region_grow(size_t bytes) {
    size_t pages = bytes / ARENA_PAGE + (bytes % ARENA_PAGE != 0);

    if (pages > (arena_limit - arena_in_use) / ARENA_PAGE) {
        return 0;
    }
    arena_in_use += pages * ARENA_PAGE;
    return 1;
}

/* The allocator when memory runs out */

static int allocator_survives_exhaustion(void) {
    enum { MOST = 4096 };
    static void *blocks[MOST];
    int count = 0;
    int fault;

    /* Leave room for about a hundred blocks of this size. */
    arena_limit = arena_in_use + 100 * 65536;
    while (count < MOST) {
        void *block = shim_malloc(60000);

        if (block == NULL) {
            break;
        }
        memset(block, count, 60000);
        blocks[count++] = block;
    }
    if (count < 90 || count == MOST) {
        return __LINE__;
    }
    fault = allocator_check();
    if (fault != 0) {
        return fault;
    }

    /* A refusal leaves the heap usable. Smaller requests still go through
     * until the last gap is filled, and freeing makes room again. */
    if (shim_malloc(1 << 20) != NULL) {
        return __LINE__;
    }
    for (int i = 0; i < count; i += 2) {
        shim_free(blocks[i]);
    }
    for (int i = 0; i < count; i += 2) {
        blocks[i] = shim_malloc(60000);
        if (blocks[i] == NULL) {
            return __LINE__;
        }
    }
    for (int i = 0; i < count; i++) {
        shim_free(blocks[i]);
    }
    arena_limit = ARENA_SIZE;
    return allocator_joins_free_memory();
}

/* The formatter against the host's formatter */

static uint64_t random_state = 0x9e3779b97f4a7c15u;

static uint64_t next_random(void) {
    random_state ^= random_state << 13;
    random_state ^= random_state >> 7;
    random_state ^= random_state << 17;
    return random_state;
}

static unsigned below(unsigned limit) {
    return (unsigned)(next_random() % limit);
}

/* Numbers near the limits of every integer type turn up far more often than
 * chance would bring them. */
static uint64_t random_value(void) {
    static const uint64_t notable[] = {
        0,
        1,
        7,
        8,
        9,
        10,
        0x7f,
        0x80,
        0xff,
        0x100,
        0x7fff,
        0x8000,
        0xffff,
        0x7fffffff,
        0x80000000u,
        0xffffffffu,
        0x100000000u,
        0x7fffffffffffffffu,
        0x8000000000000000u,
        0xffffffffffffffffu,
    };
    uint64_t value;

    switch (below(4)) {
        case 0:
            value = notable[below(sizeof(notable) / sizeof(notable[0]))];
            break;
        case 1:
            value = next_random() >> below(64);
            break;
        default:
            value = next_random();
            break;
    }
    return below(4) == 0 ? (uint64_t)0 - value : value;
}

static long failures;

/* Format the same arguments with both formatters into buffers of the same
 * size and compare every result visible to the caller of snprintf. */
static void compare(size_t size, const char *format, ...) {
    char ours[96];
    char theirs[96];
    va_list first;
    va_list second;
    int our_length;
    int their_length;

    memset(ours, '#', sizeof(ours));
    memset(theirs, '#', sizeof(theirs));
    va_start(first, format);
    va_copy(second, first);
    our_length = shim_vsnprintf(ours, size, format, first);
    their_length = vsnprintf(theirs, size, format, second);
    va_end(first);
    va_end(second);

    if (our_length != their_length || memcmp(ours, theirs, sizeof(ours)) != 0) {
        if (failures++ < 10) {
            ours[sizeof(ours) - 1] = theirs[sizeof(theirs) - 1] = '\0';
            printf(
                "format \"%s\" into %zu bytes gives %d \"%s\", and the C library gives %d \"%s\"\n",
                format,
                size,
                our_length,
                size ? ours : "",
                their_length,
                size ? theirs : ""
            );
        }
    }
}

/* Build one random conversion and try it. Combinations with undefined
 * behaviour in the C standard are not generated, because the two formatters
 * are free to differ on them. */
static void compare_random_conversion(void) {
    static const char *const lengths[] = {"", "hh", "h", "l", "ll", "j", "z", "t"};
    static const char letters[] = "diuoxXcs";
    char letter = letters[below(sizeof(letters) - 1)];
    const char *allowed_flags = letter == 'd' || letter == 'i'   ? "-+ 0"
                                : letter == 'u'                  ? "-0"
                                : letter == 'c' || letter == 's' ? "-"
                                                                 : "-#0";
    const char *length = letter == 'c' || letter == 's' ? "" : lengths[below(8)];
    char format[64];
    char text[32];
    size_t at = 0;
    int width_argument = 0;
    int precision_argument = 0;
    int star_width = 0;
    int star_precision = 0;
    size_t size = below(4) == 0 ? below(8) : 64;
    uint64_t value = random_value();

    format[at++] = '<';
    format[at++] = '%';
    for (const char *flag = allowed_flags; *flag != '\0'; flag++) {
        if (below(3) == 0) {
            format[at++] = *flag;
        }
    }
    switch (below(3)) {
        case 0:
            break;
        case 1:
            at += (size_t)sprintf(format + at, "%u", below(24));
            break;
        default:
            format[at++] = '*';
            star_width = 1;
            width_argument = (int)below(48) - 24;
            break;
    }
    if (letter != 'c') {
        switch (below(3)) {
            case 0:
                break;
            case 1:
                at += (size_t)sprintf(format + at, ".%u", below(24));
                break;
            default:
                format[at++] = '.';
                format[at++] = '*';
                star_precision = 1;
                precision_argument = (int)below(28) - 4;
                break;
        }
    }
    at += (size_t)sprintf(format + at, "%s%c>", length, letter);
    format[at] = '\0';

    for (size_t i = 0; i < sizeof(text) - 1; i++) {
        text[i] = (char)('a' + below(26));
    }
    text[below(sizeof(text))] = '\0';
    text[sizeof(text) - 1] = '\0';

    /* The type of the argument has to match the length modifier, so every
     * length gets a call of its own. */
#define CALL(argument)                                                           \
    do {                                                                         \
        if (star_width && star_precision)                                        \
            compare(size, format, width_argument, precision_argument, argument); \
        else if (star_width)                                                     \
            compare(size, format, width_argument, argument);                     \
        else if (star_precision)                                                 \
            compare(size, format, precision_argument, argument);                 \
        else                                                                     \
            compare(size, format, argument);                                     \
    } while (0)

    if (letter == 's') {
        CALL(text);
    } else if (letter == 'c') {
        CALL((int)('a' + below(26)));
    } else if (length[0] == '\0' || length[0] == 'h') {
        CALL((int)value);
    } else if (strcmp(length, "l") == 0) {
        CALL((long)value);
    } else if (strcmp(length, "ll") == 0) {
        CALL((long long)value);
    } else if (strcmp(length, "j") == 0) {
        CALL((intmax_t)value);
    } else if (strcmp(length, "z") == 0) {
        CALL((size_t)value);
    } else {
        CALL((ptrdiff_t)value);
    }
#undef CALL
}

static int report(const char *what, int fault) {
    if (fault != 0) {
        printf("%s fails at line %d\n", what, fault);
    }
    return fault != 0;
}

int main(void) {
    int failed = 0;

    /* The arena starts on a page boundary, which leaves the odd address of
     * the region as the only misalignment for the allocator to handle. One
     * page more than the arena leaves room to find such a boundary in any
     * block of memory. */
    arena = malloc(ARENA_SIZE + ARENA_PAGE);
    if (arena == NULL) {
        printf("no memory for the arena\n");
        return 1;
    }
    arena += ARENA_PAGE - (uintptr_t)arena % ARENA_PAGE;
    /* A module starts with part of a page free after its static data. */
    arena_in_use = ARENA_PAGE;

    failed |=
        report("the table of formats, with the C library of this machine", host_format_test());
    failed |= report("the table of formats", format_test());
    for (long i = 0; i < 3000000; i++) {
        compare_random_conversion();
    }
    if (failures != 0) {
        printf("%ld random conversions differ from the C library\n", failures);
        failed = 1;
    }

    for (uint32_t seed = 1; seed <= 200 && !failed; seed++) {
        failed |= report("the random allocator test", allocator_test(seed, 20000));
        failed |= report("joining free memory", allocator_joins_free_memory());
    }
    failed |= report("refusing impossible requests", allocator_refuses_the_impossible());
    failed |= report("growing in place", allocator_grows_in_place());
    failed |= report("running out of memory", allocator_survives_exhaustion());

    printf(failed ? "the C library has faults\n" : "the C library holds\n");
    return failed;
}
