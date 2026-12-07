/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file is a randomized test of the allocator. It keeps a table of
 * blocks, each filled with a pattern of its own, and at every step allocates,
 * resizes or frees one of them. A block whose pattern has changed was
 * overwritten by something else, which is how memory that was handed out
 * twice shows up.
 *
 * The same file is compiled into the WebAssembly test module and into the
 * native test program. Every function returns 0 when all is well, and
 * otherwise the number of the line that found the fault. */

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

size_t allocator_heap_size(void);
int allocator_check(void);

#define SLOT_COUNT 256
#define ALIGNMENT 16

struct slot {
    unsigned char *contents;
    size_t size;
    unsigned char seed;
};

static struct slot slots[SLOT_COUNT];
static uint32_t random_state;

/* This is a small generator with a fixed sequence for each seed, so that a
 * failure can be repeated. */
static uint32_t next_random(void) {
    random_state ^= random_state << 13;
    random_state ^= random_state >> 17;
    random_state ^= random_state << 5;
    return random_state;
}

/* The sizes are mostly small, as in a real program, with some large ones so
 * that blocks of very different sizes end up next to each other. */
static size_t random_size(void) {
    uint32_t kind = next_random() % 100;

    if (kind < 5) {
        return next_random() % 17;
    }
    if (kind < 80) {
        return next_random() % 257;
    }
    if (kind < 95) {
        return next_random() % 65537;
    }
    return next_random() % 1048577;
}

static unsigned char pattern_at(const struct slot *slot, size_t index) {
    return (unsigned char)(slot->seed + index * 31u);
}

static void fill(struct slot *slot, size_t from) {
    for (size_t i = from; i < slot->size; i++) {
        slot->contents[i] = pattern_at(slot, i);
    }
}

static int intact(const struct slot *slot, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (slot->contents[i] != pattern_at(slot, i)) {
            return 0;
        }
    }
    return 1;
}

static int release_all(void) {
    for (int i = 0; i < SLOT_COUNT; i++) {
        if (slots[i].contents == NULL) {
            continue;
        }
        if (!intact(&slots[i], slots[i].size)) {
            return __LINE__;
        }
        free(slots[i].contents);
        slots[i].contents = NULL;
    }
    return allocator_check();
}

/* Run the given number of random steps. Running out of memory is a failure
 * here, so the caller has to provide enough. */
int allocator_test(uint32_t seed, uint32_t steps) {
    int fault;

    random_state = seed != 0 ? seed : 1;
    memset(slots, 0, sizeof(slots));

    for (uint32_t step = 0; step < steps; step++) {
        struct slot *slot = &slots[next_random() % SLOT_COUNT];
        uint32_t choice = next_random() % 100;

        if (slot->contents == NULL) {
            slot->size = random_size();
            slot->seed = (unsigned char)next_random();
            if (choice < 30) {
                slot->contents = calloc(1, slot->size);
                if (slot->contents == NULL) {
                    return __LINE__;
                }
                for (size_t i = 0; i < slot->size; i++) {
                    if (slot->contents[i] != 0) {
                        return __LINE__;
                    }
                }
            } else {
                slot->contents = malloc(slot->size);
                if (slot->contents == NULL) {
                    return __LINE__;
                }
            }
            if ((uintptr_t)slot->contents % ALIGNMENT != 0) {
                return __LINE__;
            }
            fill(slot, 0);
        } else if (choice < 40) {
            size_t old_size = slot->size;
            size_t new_size = random_size();
            size_t kept = old_size < new_size ? old_size : new_size;
            unsigned char *moved;

            /* A size of 0 would free the block, and the other branch covers
             * that case. */
            if (new_size == 0) {
                new_size = 1, kept = old_size < 1 ? old_size : 1;
            }
            if (!intact(slot, old_size)) {
                return __LINE__;
            }
            moved = realloc(slot->contents, new_size);
            if (moved == NULL) {
                return __LINE__;
            }
            if ((uintptr_t)moved % ALIGNMENT != 0) {
                return __LINE__;
            }
            slot->contents = moved;
            slot->size = new_size;
            if (!intact(slot, kept)) {
                return __LINE__;
            }
            fill(slot, kept);
        } else {
            if (!intact(slot, slot->size)) {
                return __LINE__;
            }
            free(slot->contents);
            slot->contents = NULL;
        }

        if (step % 64 == 0) {
            fault = allocator_check();
            if (fault != 0) {
                return fault;
            }
        }
    }

    fault = allocator_check();
    if (fault != 0) {
        return fault;
    }
    return release_all();
}

/* With everything freed, the heap has to be one free block again. A request
 * for nearly all of it is then served without the heap growing. */
int allocator_joins_free_memory(void) {
    size_t heap = allocator_heap_size();
    void *nearly_all;

    if (heap < 1024) {
        return __LINE__;
    }
    nearly_all = malloc(heap - 64);
    if (nearly_all == NULL) {
        return __LINE__;
    }
    if (allocator_heap_size() != heap) {
        return __LINE__;
    }
    free(nearly_all);
    return allocator_check();
}

/* Requests that cannot be served are refused and leave everything as it
 * was. */
int allocator_refuses_the_impossible(void) {
    unsigned char *block = malloc(100);
    size_t heap;

    if (block == NULL) {
        return __LINE__;
    }
    memset(block, 0x5a, 100);
    heap = allocator_heap_size();

    if (malloc(SIZE_MAX) != NULL) {
        return __LINE__;
    }
    if (malloc(SIZE_MAX - 64) != NULL) {
        return __LINE__;
    }
    if (calloc(SIZE_MAX / 2, 3) != NULL) {
        return __LINE__;
    }
    if (calloc(65536, SIZE_MAX / 65536 + 1) != NULL) {
        return __LINE__;
    }
    if (realloc(block, SIZE_MAX - 64) != NULL) {
        return __LINE__;
    }
    for (int i = 0; i < 100; i++) {
        if (block[i] != 0x5a) {
            return __LINE__;
        }
    }
    if (allocator_heap_size() != heap) {
        return __LINE__;
    }

    /* Freeing nothing is allowed, and a resize to nothing frees. */
    free(NULL);
    if (realloc(block, 0) != NULL) {
        return __LINE__;
    }
    block = realloc(NULL, 10);
    if (block == NULL) {
        return __LINE__;
    }
    free(block);
    return allocator_check();
}

/* A buffer at the end of the heap grows where it is, however often it is
 * resized, because the heap grows with it. This is how the output buffer of
 * an encoder grows. Call this with everything else freed. */
int allocator_grows_in_place(void) {
    size_t heap = allocator_heap_size();
    /* Use up the free memory that is there, so that the buffer lands at the
     * end of the heap. */
    void *filler = heap >= 1024 ? malloc(heap - 64) : NULL;
    unsigned char *buffer = malloc(4096);
    unsigned char *start = buffer;

    if (buffer == NULL) {
        return __LINE__;
    }
    for (size_t size = 8192; size <= 8u * 1024 * 1024; size *= 2) {
        buffer[size / 2 - 1] = (unsigned char)size;
        buffer = realloc(buffer, size);
        if (buffer != start) {
            return __LINE__;
        }
        if (buffer[size / 2 - 1] != (unsigned char)size) {
            return __LINE__;
        }
    }
    free(buffer);
    free(filler);
    return allocator_check();
}
