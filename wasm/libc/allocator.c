/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file is an allocator for a freestanding WebAssembly build, with
 * malloc, calloc, realloc and free.
 *
 * The heap is one run of memory that starts after the static data and grows at
 * its far end, because WebAssembly memory can grow nowhere else. It is divided
 * into blocks that lie back to back. Every block starts with a header that
 * holds its own size and the size of the block before it, so both neighbours
 * of a block can be found from the block itself. Freeing a block joins it with
 * a free neighbour on either side, which keeps free memory from staying split
 * into pieces.
 *
 * Free blocks are kept on lists by size. List n holds the blocks whose size is
 * at least 2 to the power n and less than twice that. A request looks through
 * the list for its own size for a block that is large enough, and failing that
 * takes the first block of the next list that has one. Any part of the block
 * beyond the request becomes a free block again.
 *
 * The file also runs outside WebAssembly, for testing. A build that defines
 * TEST_HEAP supplies three functions that stand in for the memory of a
 * module, and a build that defines ALLOCATOR_CHECK gets a function that
 * examines the whole heap. */

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* Every address returned by malloc is a multiple of this, which is the
 * strictest alignment of any C type on wasm32. */
#define ALIGNMENT ((size_t)16)

struct block {
    /* This is the size of the block in bytes, header included. Sizes are
     * multiples of the alignment, which leaves the lowest bit free to say
     * whether the block is in use. */
    size_t size_and_use;
    /* This is the size of the block that lies right before this one, or 0 for
     * the first block of the heap. */
    size_t previous_size;
    /* These are the links of a free list. A block in use has no need of them,
     * and its contents start here. */
    struct block *next_free;
    struct block *previous_free;
};

#define IN_USE ((size_t)1)
#define HEADER_SIZE (2 * sizeof(size_t))
#define ROUND_UP(value, step) (((value) + (step) - 1) / (step) * (step))
#define SMALLEST_BLOCK ROUND_UP(sizeof(struct block), ALIGNMENT)

/* Blocks start at addresses that leave this remainder when divided by the
 * alignment, so that the contents, which follow the header, are aligned. */
#define BLOCK_PHASE ((ALIGNMENT - HEADER_SIZE % ALIGNMENT) % ALIGNMENT)

/* Larger requests are refused, as in other C libraries, because the
 * distance between two pointers into one object has to fit a ptrdiff_t. */
#define LARGEST_REQUEST ((size_t)PTRDIFF_MAX - HEADER_SIZE - ALIGNMENT)

#define LIST_COUNT (sizeof(size_t) * 8)

static struct block *free_lists[LIST_COUNT];

/* The heap covers the addresses from heap_start up to heap_end. Both are 0
 * until the first request arrives. last_block is the block that ends at
 * heap_end, or NULL while the heap is empty. */
static uintptr_t heap_start;
static uintptr_t heap_end;
static struct block *last_block;

/* Where the memory comes from */

#ifdef TEST_HEAP

uintptr_t test_region_start(void);
uintptr_t test_region_end(void);
int test_region_grow(size_t bytes);

#define region_start test_region_start
#define region_end test_region_end
#define region_grow test_region_grow

#else

#define PAGE_SIZE ((size_t)65536)

/* A full memory of 65536 pages would end one past the largest address that
 * fits in a pointer. Stopping one page short keeps every end address
 * representable. */
#define MOST_PAGES ((size_t)65535)

/* A request for more memory asks for at least this many pages, so that a
 * run of small requests does not turn into a run of memory.grow calls. */
#define FEWEST_PAGES_TO_ADD ((size_t)16)

/* The linker places this symbol at the first address past the static data
 * and the stack. */
extern unsigned char __heap_base;

static uintptr_t region_start(void) {
    return (uintptr_t)&__heap_base;
}

static uintptr_t region_end(void) {
    return (uintptr_t)(__builtin_wasm_memory_size(0) * PAGE_SIZE);
}

static int add_pages(size_t pages) {
    size_t present = __builtin_wasm_memory_size(0);

    if (present > MOST_PAGES || pages > MOST_PAGES - present) {
        return 0;
    }
    return __builtin_wasm_memory_grow(0, pages) != SIZE_MAX;
}

/* Make the memory at least the given number of bytes longer. The result is 0
 * when the host has no more to give. */
static int region_grow(size_t bytes) {
    size_t needed = bytes / PAGE_SIZE + (bytes % PAGE_SIZE != 0);

    /* Near the limit of the memory the rounded request can fail where the
     * exact one still fits. */
    if (needed < FEWEST_PAGES_TO_ADD && add_pages(FEWEST_PAGES_TO_ADD)) {
        return 1;
    }
    return add_pages(needed);
}

#endif

/* Blocks and their neighbours */

static size_t size_of(const struct block *block) {
    return block->size_and_use & ~IN_USE;
}

static int in_use(const struct block *block) {
    return (block->size_and_use & IN_USE) != 0;
}

static struct block *block_after(const struct block *block) {
    uintptr_t end = (uintptr_t)block + size_of(block);

    return end == heap_end ? NULL : (struct block *)end;
}

static struct block *block_before(const struct block *block) {
    if (block->previous_size == 0) {
        return NULL;
    }
    return (struct block *)((uintptr_t)block - block->previous_size);
}

/* Record the size of a block, in the block and in the block after it. A
 * block with nothing after it is the last one of the heap. */
static void set_size(struct block *block, size_t size, size_t use) {
    struct block *after;

    block->size_and_use = size | use;
    after = block_after(block);
    if (after != NULL) {
        after->previous_size = size;
    } else {
        last_block = block;
    }
}

/* The free lists */

static unsigned list_for(size_t size) {
    return 63u - (unsigned)__builtin_clzll((unsigned long long)size);
}

static void list_insert(struct block *block) {
    struct block **head = &free_lists[list_for(size_of(block))];

    block->previous_free = NULL;
    block->next_free = *head;
    if (*head != NULL) {
        (*head)->previous_free = block;
    }
    *head = block;
}

/* Take a block off its list. This goes by the size of the block, so it has
 * to happen before the size changes. */
static void list_remove(struct block *block) {
    if (block->previous_free != NULL) {
        block->previous_free->next_free = block->next_free;
    } else {
        free_lists[list_for(size_of(block))] = block->next_free;
    }
    if (block->next_free != NULL) {
        block->next_free->previous_free = block->previous_free;
    }
}

/* Find a free block of at least the given size and take it off its list.
 * The result is NULL when there is none. */
static struct block *take_free_block(size_t size) {
    unsigned list = list_for(size);

    for (struct block *block = free_lists[list]; block != NULL; block = block->next_free) {
        if (size_of(block) >= size) {
            list_remove(block);
            return block;
        }
    }

    /* Every block on a later list is larger than the request. */
    for (list++; list < LIST_COUNT; list++) {
        struct block *block = free_lists[list];

        if (block != NULL) {
            list_remove(block);
            return block;
        }
    }
    return NULL;
}

/* Put a block that is marked as free on a free list, after joining it with
 * a free block on either side. */
static void release(struct block *block) {
    struct block *after = block_after(block);
    struct block *before = block_before(block);

    if (after != NULL && !in_use(after)) {
        list_remove(after);
        set_size(block, size_of(block) + size_of(after), 0);
    }
    if (before != NULL && !in_use(before)) {
        list_remove(before);
        set_size(before, size_of(before) + size_of(block), 0);
        block = before;
    }
    list_insert(block);
}

/* Cut a block in use down to the given size and release the rest. A rest
 * that is too small to be a block stays with the block. */
static void trim(struct block *block, size_t size) {
    size_t rest = size_of(block) - size;
    struct block *tail;

    if (rest < SMALLEST_BLOCK) {
        return;
    }
    tail = (struct block *)((uintptr_t)block + size);
    tail->size_and_use = rest;
    set_size(block, size, IN_USE);
    set_size(tail, rest, 0);
    release(tail);
}

/* Growing the heap */

static uintptr_t round_to_phase(uintptr_t address, int upward) {
    uintptr_t below = (address - BLOCK_PHASE) / ALIGNMENT * ALIGNMENT + BLOCK_PHASE;

    return upward && below != address ? below + ALIGNMENT : below;
}

/* Make the memory between the end of the heap and the end of the region a
 * free block. */
static void take_in_region(void) {
    uintptr_t new_end = round_to_phase(region_end(), 0);
    struct block *block = (struct block *)heap_end;

    if (new_end < heap_end || new_end - heap_end < SMALLEST_BLOCK) {
        return;
    }
    block->previous_size = last_block != NULL ? size_of(last_block) : 0;
    block->size_and_use = new_end - heap_end;
    heap_end = new_end;
    last_block = block;
    release(block);
}

/* Add at least the given number of bytes to the end of the heap, as a free
 * block or as part of the free block that was last. The number is a multiple
 * of the alignment. The result is 0 when the host has no more memory. */
static int grow_heap(size_t bytes) {
    uintptr_t wanted_end;
    uintptr_t usable_end = round_to_phase(region_end(), 0);

    if (__builtin_add_overflow(heap_end, bytes, &wanted_end)) {
        return 0;
    }
    if (usable_end < wanted_end && !region_grow(wanted_end - usable_end)) {
        return 0;
    }
    take_in_region();
    return 1;
}

/* Set up the heap on first use. A WebAssembly memory starts out a little
 * longer than its static data, and that stretch is where the heap begins. */
static void start_heap(void) {
    if (heap_start != 0) {
        return;
    }
    heap_start = round_to_phase(region_start(), 1);
    heap_end = heap_start;
    take_in_region();
}

static size_t block_size_for(size_t request) {
    size_t size = ROUND_UP(request + HEADER_SIZE, ALIGNMENT);

    return size < SMALLEST_BLOCK ? SMALLEST_BLOCK : size;
}

/* The four functions */

void *malloc(size_t size) {
    size_t needed;
    struct block *block;

    if (size > LARGEST_REQUEST) {
        return NULL;
    }
    needed = block_size_for(size);
    start_heap();

    block = take_free_block(needed);
    if (block == NULL) {
        /* A free block at the end of the heap is too small, or it would have
         * been found, but it counts toward the request once the heap grows. */
        size_t at_end = last_block != NULL && !in_use(last_block) ? size_of(last_block) : 0;

        if (!grow_heap(needed - at_end)) {
            return NULL;
        }
        block = take_free_block(needed);
        if (block == NULL) {
            return NULL;
        }
    }

    block->size_and_use |= IN_USE;
    trim(block, needed);
    return (char *)block + HEADER_SIZE;
}

void free(void *contents) {
    struct block *block;

    if (contents == NULL) {
        return;
    }
    block = (struct block *)((char *)contents - HEADER_SIZE);

    /* Freeing a block twice would put it on a free list twice and hand the
     * same memory out to two callers later. Stop here instead. */
    if (!in_use(block)) {
        __builtin_trap();
    }
    block->size_and_use &= ~IN_USE;
    release(block);
}

void *calloc(size_t count, size_t size) {
    size_t total;
    void *contents;

    if (__builtin_mul_overflow(count, size, &total)) {
        return NULL;
    }
    contents = malloc(total);
    if (contents != NULL) {
        memset(contents, 0, total);
    }
    return contents;
}

/* This function gives the free memory that directly follows a block, in
   bytes. */
static size_t room_after(const struct block *block) {
    const struct block *after = block_after(block);

    return after != NULL && !in_use(after) ? size_of(after) : 0;
}

void *realloc(void *contents, size_t size) {
    struct block *block;
    size_t needed;
    void *moved;

    if (contents == NULL) {
        return malloc(size);
    }
    if (size == 0) {
        free(contents);
        return NULL;
    }
    if (size > LARGEST_REQUEST) {
        return NULL;
    }
    needed = block_size_for(size);
    block = (struct block *)((char *)contents - HEADER_SIZE);

    if (size_of(block) < needed) {
        /* A block grows in place when free memory follows it. At the end of
         * the heap the extra memory can be requested from WebAssembly,
         * which lets a buffer that keeps growing stay where it is. */
        size_t reach = size_of(block) + room_after(block);

        if (reach < needed && (uintptr_t)block + reach == heap_end && grow_heap(needed - reach)) {
            reach = size_of(block) + room_after(block);
        }
        if (reach >= needed) {
            list_remove(block_after(block));
            set_size(block, reach, IN_USE);
        }
    }
    if (size_of(block) >= needed) {
        trim(block, needed);
        return contents;
    }

    moved = malloc(size);
    if (moved == NULL) {
        return NULL;
    }
    memcpy(moved, contents, size_of(block) - HEADER_SIZE);
    free(contents);
    return moved;
}

/* Examining the heap */

#ifdef ALLOCATOR_CHECK

size_t allocator_heap_size(void) {
    return heap_end - heap_start;
}

/* Walk the whole heap and the free lists and check them against the
 * invariants stated in this file's comments. The result is 0 when
 * everything holds, and otherwise the number of the line that found a
 * fault. */
int allocator_check(void) {
    size_t free_in_heap = 0;
    size_t free_on_lists = 0;
    size_t previous_size = 0;
    int previous_free = 0;
    const struct block *last_seen = NULL;

    if (heap_start == 0) {
        return 0;
    }
    for (uintptr_t at = heap_start; at != heap_end;) {
        const struct block *block = (const struct block *)at;
        size_t size = size_of(block);

        if (at % ALIGNMENT != BLOCK_PHASE) {
            return __LINE__;
        }
        if (size < SMALLEST_BLOCK || size % ALIGNMENT != 0) {
            return __LINE__;
        }
        if (size > heap_end - at) {
            return __LINE__;
        }
        if (block->previous_size != previous_size) {
            return __LINE__;
        }
        if (!in_use(block) && previous_free) {
            return __LINE__;
        }
        if (!in_use(block)) {
            free_in_heap++;
        }
        previous_free = !in_use(block);
        previous_size = size;
        last_seen = block;
        at += size;
    }
    if (last_seen != last_block) {
        return __LINE__;
    }

    for (unsigned list = 0; list < LIST_COUNT; list++) {
        const struct block *before = NULL;

        for (const struct block *block = free_lists[list]; block != NULL;
             block = block->next_free) {
            if ((uintptr_t)block < heap_start || (uintptr_t)block >= heap_end) {
                return __LINE__;
            }
            if (in_use(block)) {
                return __LINE__;
            }
            if (list_for(size_of(block)) != list) {
                return __LINE__;
            }
            if (block->previous_free != before) {
                return __LINE__;
            }
            before = block;
            free_on_lists++;
            if (free_on_lists > free_in_heap) {
                return __LINE__;
            }
        }
    }
    if (free_on_lists != free_in_heap) {
        return __LINE__;
    }
    return 0;
}

#endif
