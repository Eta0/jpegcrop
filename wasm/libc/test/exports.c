/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* These are the entry points of the WebAssembly test module.
 * test/libc.test.mjs calls them under node. The tests themselves are in
 * allocator_test.c and format_test.c. */

#include <stddef.h>
#include <stdint.h>

#define EXPORT(name) __attribute__((export_name(#name)))

int allocator_test(uint32_t seed, uint32_t steps);
int allocator_joins_free_memory(void);
int allocator_refuses_the_impossible(void);
int allocator_grows_in_place(void);
size_t allocator_heap_size(void);
int format_test(void);

EXPORT(allocator_test)
int export_allocator_test(uint32_t seed, uint32_t steps) {
    return allocator_test(seed, steps);
}

EXPORT(allocator_joins_free_memory)
int export_allocator_joins_free_memory(void) {
    return allocator_joins_free_memory();
}

EXPORT(allocator_refuses_the_impossible)
int export_allocator_refuses_the_impossible(void) {
    return allocator_refuses_the_impossible();
}

EXPORT(allocator_grows_in_place)
int export_allocator_grows_in_place(void) {
    return allocator_grows_in_place();
}

EXPORT(allocator_heap_size)
uint32_t export_allocator_heap_size(void) {
    return (uint32_t)allocator_heap_size();
}

EXPORT(format_test)
int export_format_test(void) {
    return format_test();
}
