// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file tests the ZIP writer. Run it with node.
//
// The archives are read back by a small reader written for this test, which
// follows the format from the end record to the directory and from there to
// each entry, in the plain form and in the ZIP64 form.

import assert from 'node:assert/strict';

import {buildZip, crc32} from '../site/zip.js';

// The CRC-32 standard gives this check value for these nine digits.
assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
assert.equal(crc32(new Uint8Array(0)), 0);

function bytesOfLength(length, seed) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        bytes[i] = (i * 31 + seed) & 0xff;
    }
    return bytes;
}

const files = [
    {name: 'first-cropped.jpg', bytes: bytesOfLength(5000, 1)},
    {name: 'żółw 写真 ✓-cropped.jpg', bytes: bytesOfLength(70000, 2)},
    {name: 'empty.jpg', bytes: bytesOfLength(0, 3)},
    {name: 'last-cropped.jpg', bytes: bytesOfLength(1234, 4)},
];
const entries =
    files.map(({name, bytes}) => ({name, data: new Blob([bytes]), checksum: crc32(bytes)}));

// Read an archive back into a list of names and contents.
function readZip(archive) {
    const view = new DataView(archive.buffer, archive.byteOffset, archive.length);
    const text = new TextDecoder('utf-8', {fatal: true});
    const wide = (at) => Number(view.getBigUint64(at, true));

    const end = archive.length - 22;
    assert.equal(view.getUint32(end, true), 0x06054b50);
    let count = view.getUint16(end + 10, true);
    let directorySize = view.getUint32(end + 12, true);
    let directoryStart = view.getUint32(end + 16, true);
    const isZip64 =
        count === 0xffff || directorySize === 0xffffffff || directoryStart === 0xffffffff;
    if (isZip64) {
        const locator = end - 20;
        assert.equal(view.getUint32(locator, true), 0x07064b50);
        const record = wide(locator + 8);
        assert.equal(view.getUint32(record, true), 0x06064b50);
        assert.equal(record + 12 + wide(record + 4), locator);
        count = wide(record + 32);
        directorySize = wide(record + 40);
        directoryStart = wide(record + 48);
    }
    assert.equal(directoryStart + directorySize, isZip64 ? end - 76 : end);

    const found = [];
    let at = directoryStart;
    for (let i = 0; i < count; i++) {
        assert.equal(view.getUint32(at, true), 0x02014b50);
        const nameLength = view.getUint16(at + 28, true);
        const extraLength = view.getUint16(at + 30, true);
        const name = text.decode(archive.subarray(at + 46, at + 46 + nameLength));
        let size = view.getUint32(at + 24, true);
        let position = view.getUint32(at + 42, true);
        if (extraLength > 0) {
            const extra = at + 46 + nameLength;
            assert.equal(view.getUint16(extra, true), 0x0001);
            assert.equal(size, 0xffffffff);
            assert.equal(position, 0xffffffff);
            size = wide(extra + 4);
            position = wide(extra + 20);
        }

        // The header in front of the data has to agree with the directory.
        assert.equal(view.getUint32(position, true), 0x04034b50);
        assert.equal(view.getUint16(position + 6, true), view.getUint16(at + 8, true));
        assert.equal(view.getUint32(position + 14, true), view.getUint32(at + 16, true));
        assert.equal(view.getUint16(position + 26, true), nameLength);
        const dataStart = position + 30 + nameLength + view.getUint16(position + 28, true);
        const data = archive.subarray(dataStart, dataStart + size);
        assert.equal(crc32(data), view.getUint32(at + 16, true));
        found.push({name, data});
        at += 46 + nameLength + extraLength;
    }
    assert.equal(at, directoryStart + directorySize);
    return found;
}

async function check(widest) {
    const archive =
        new Uint8Array(await buildZip(entries, new Date(2026, 0, 2, 3, 4, 6), widest).arrayBuffer()
        );
    const found = readZip(archive);
    assert.deepEqual(found.map((entry) => entry.name), files.map((file) => file.name));
    for (const [index, entry] of found.entries()) {
        assert.equal(Buffer.compare(entry.data, files[index].bytes), 0);
    }
    return archive;
}

// The limits of the format are far away for files of this size, so the
// archive is plain.
const plain = await check(undefined);
assert.equal(new DataView(plain.buffer).getUint16(plain.length - 22 + 10, true), files.length);

// Lowered limits bring the ZIP64 form within reach. The first entry stays
// plain, the second is too large for the limit and the rest lie past it.
const widePositions = await check({position: 6000, count: 0xffff});
assert.ok(widePositions.length > plain.length);

// This archive has too many entries for the count field of the plain end
// record.
const wideCount = await check({position: 0xffffffff, count: 3});
assert.equal(new DataView(wideCount.buffer).getUint16(wideCount.length - 22 + 10, true), 0xffff);

// Times are stored in local time with two second steps.
{
    const view = new DataView(plain.buffer);
    assert.equal(view.getUint16(10, true), (3 << 11) | (4 << 5) | 3);
    assert.equal(view.getUint16(12, true), ((2026 - 1980) << 9) | (1 << 5) | 2);
}

console.log('zip archives hold');
