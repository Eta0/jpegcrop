// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file runs the tests of the C library underneath the WebAssembly
// modules. Run it with node.
//
// The tests themselves are written in C, in wasm/libc/test, and the build
// compiles them into libc-test.wasm together with the library. Every test
// returns 0 when it holds, and otherwise the line in its C file that found
// the fault.

import assert from 'node:assert/strict';
import fs from 'node:fs';

const testModule =
    new WebAssembly.Module(fs.readFileSync(new URL('./libc-test.wasm', import.meta.url)));

// The library keeps its state in the memory of an instance, so a fresh
// instance is a fresh heap.
const freshLibrary = () => new WebAssembly.Instance(testModule, {}).exports;

assert.equal(freshLibrary().format_test(), 0);

// These tests run the allocator on a heap that starts out empty.
{
    const library = freshLibrary();
    assert.equal(library.allocator_refuses_the_impossible(), 0);
    assert.equal(library.allocator_grows_in_place(), 0);
    assert.equal(library.allocator_joins_free_memory(), 0);
}

// These tests allocate, resize and free at random, from several starting
// seeds.
for (const seed of [1, 2, 3, 0x12345678, 0xffffffff]) {
    const library = freshLibrary();
    assert.equal(library.allocator_test(seed, 10000), 0);
    assert.equal(library.allocator_joins_free_memory(), 0);
}

// The last test is a long run on one heap. The blocks that are alive at any
// moment add up to a few megabytes, and the run allocates more than a
// gigabyte in all. The heap stays small only when freed memory is found again
// and joined up.
{
    const library = freshLibrary();
    for (let round = 0; round < 10; round++) {
        assert.equal(library.allocator_test(100 + round, 10000), 0);
    }
    assert.ok(library.allocator_heap_size() < 64 * 1024 * 1024);
    assert.equal(library.allocator_joins_free_memory(), 0);
    assert.equal(library.allocator_grows_in_place(), 0);
}

console.log('the C library holds');
