// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file writes a ZIP archive that holds its files as they are, without
// compressing them. A JPEG is compressed already, so packing it again would
// cost time and save next to nothing.
//
// An archive is a run of entries, each a short header followed by the bytes
// of one file. After the entries comes a directory that lists every entry
// again with its position, and after that an end record that tells a reader
// where the directory starts.
//
// The format in its first form counts positions in 32 bits and entries in
// 16. An archive past either limit is written in the ZIP64 form, which adds
// a second end record with 64 bit fields and stores wide sizes and a wide
// position beside each entry that needs them.

const textEncoder = new TextEncoder();

const CRC_TABLE = new Uint32Array(256);
for (let value = 0; value < 256; value++) {
    let remainder = value;
    for (let bit = 0; bit < 8; bit++) {
        remainder = remainder & 1 ? 0xedb88320 ^ (remainder >>> 1) : remainder >>> 1;
    }
    CRC_TABLE[value] = remainder;
}

// This function gives the CRC-32 checksum kept by ZIP for each file.
export function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

// A field that holds its largest value sends the reader to the ZIP64 field
// of the same meaning, so the largest value itself has to go there too.
const WIDEST = {
    position: 0xffffffff,
    count: 0xffff
};

const VERSION_PLAIN = 10;
const VERSION_ZIP64 = 45;
const ZIP64_FIELD = 0x0001;
// This flag says that the file names are UTF-8.
const FLAGS = 0x0800;

// Build a record of a fixed size. The callback fills it in through a
// DataView and every field is little endian.
function record(size, fill) {
    const bytes = new Uint8Array(size);
    fill(new DataView(bytes.buffer));
    return bytes;
}

// ZIP stores a time as two 16 bit numbers in local time, with two second
// steps and years from 1980 to 2107.
function dosTime(date) {
    const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
}

// Join files into an archive and return it as a Blob. Each entry gives the
// name of a file, its data as a Blob and the CRC-32 of that data. The Blob
// that comes back refers to the data of the entries without copying it, so
// an archive can be larger than the memory of the page.
//
// The last argument lowers the limits at which the ZIP64 form sets in, which
// lets a test produce that form from small files.
export function buildZip(entries, modified = new Date(), widest = WIDEST) {
    const stamp = dosTime(modified);
    const parts = [];
    const directory = [];
    let position = 0;

    for (const entry of entries) {
        const name = textEncoder.encode(entry.name);
        const size = entry.data.size;
        // An entry is written wide when its size or its position needs it. The
        // header and the directory then both hold a ZIP64 field. Info-ZIP unzip
        // 6.0 warns about a UTF-8 name when only one of the two has such a field.
        const wide = position >= widest.position || size >= widest.position;
        const version = wide ? VERSION_ZIP64 : VERSION_PLAIN;
        const narrowSize = wide ? 0xffffffff : size;

        parts.push(record(30, (view) => {
                       view.setUint32(0, 0x04034b50, true);
                       view.setUint16(4, version, true);
                       view.setUint16(6, FLAGS, true);
                       view.setUint16(10, stamp.time, true);
                       view.setUint16(12, stamp.date, true);
                       view.setUint32(14, entry.checksum, true);
                       view.setUint32(18, narrowSize, true);
                       view.setUint32(22, narrowSize, true);
                       view.setUint16(26, name.length, true);
                       view.setUint16(28, wide ? 20 : 0, true);
                   }), name);
        if (wide) {
            // The size appears twice, once as stored and once as unpacked.
            parts.push(record(20, (view) => {
                view.setUint16(0, ZIP64_FIELD, true);
                view.setUint16(2, 16, true);
                view.setBigUint64(4, BigInt(size), true);
                view.setBigUint64(12, BigInt(size), true);
            }));
        }
        parts.push(entry.data);

        directory.push(record(46, (view) => {
                           view.setUint32(0, 0x02014b50, true);
                           view.setUint16(4, version, true);
                           view.setUint16(6, version, true);
                           view.setUint16(8, FLAGS, true);
                           view.setUint16(12, stamp.time, true);
                           view.setUint16(14, stamp.date, true);
                           view.setUint32(16, entry.checksum, true);
                           view.setUint32(20, narrowSize, true);
                           view.setUint32(24, narrowSize, true);
                           view.setUint16(28, name.length, true);
                           view.setUint16(30, wide ? 28 : 0, true);
                           view.setUint32(42, wide ? 0xffffffff : position, true);
                       }), name);
        if (wide) {
            directory.push(record(28, (view) => {
                view.setUint16(0, ZIP64_FIELD, true);
                view.setUint16(2, 24, true);
                view.setBigUint64(4, BigInt(size), true);
                view.setBigUint64(12, BigInt(size), true);
                view.setBigUint64(20, BigInt(position), true);
            }));
        }

        position += 30 + name.length + (wide ? 20 : 0) + size;
    }

    const directoryStart = position;
    const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
    const count = entries.length;
    const needsZip64 = count >= widest.count || directoryStart >= widest.position ||
        directorySize >= widest.position;

    parts.push(...directory);
    if (needsZip64) {
        parts.push(record(56, (view) => {
            view.setUint32(0, 0x06064b50, true);
            // This is the size of this record, not counting the 12 bytes up to
            // here.
            view.setBigUint64(4, 44n, true);
            view.setUint16(12, VERSION_ZIP64, true);
            view.setUint16(14, VERSION_ZIP64, true);
            view.setBigUint64(24, BigInt(count), true);
            view.setBigUint64(32, BigInt(count), true);
            view.setBigUint64(40, BigInt(directorySize), true);
            view.setBigUint64(48, BigInt(directoryStart), true);
        }));
        parts.push(record(20, (view) => {
            view.setUint32(0, 0x07064b50, true);
            view.setBigUint64(8, BigInt(directoryStart + directorySize), true);
            // The archive is in one piece.
            view.setUint32(16, 1, true);
        }));
    }
    parts.push(record(22, (view) => {
        view.setUint32(0, 0x06054b50, true);
        view.setUint16(8, needsZip64 ? 0xffff : count, true);
        view.setUint16(10, needsZip64 ? 0xffff : count, true);
        view.setUint32(12, needsZip64 ? 0xffffffff : directorySize, true);
        view.setUint32(16, needsZip64 ? 0xffffffff : directoryStart, true);
    }));

    return new Blob(parts, {type: 'application/zip'});
}
