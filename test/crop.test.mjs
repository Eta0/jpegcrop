// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file checks the crop, its handling of metadata and the optimizer from
// end to end. Run it with node.
//
// The test images are made here with the encoder inside the WebAssembly
// module, so the checks need no files and no other JPEG software.

import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as codec from '../site/codec.js';
import * as metadata from '../site/metadata.js';

const wasm =
    new WebAssembly.Module(fs.readFileSync(new URL('../site/jpegcrop.wasm', import.meta.url)));
const optimizer =
    new WebAssembly.Module(fs.readFileSync(new URL('../site/jpegopt.wasm', import.meta.url)));

const WIDTH = 331;
const HEIGHT = 245;

// This is an image with smooth colour, hard edges and fine detail, so that a
// block copied from the wrong place cannot pass for the right one.
function testPixels() {
    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const at = (y * WIDTH + x) * 4;
            pixels[at] = 128 + 100 * Math.sin(x / 17) + (x % 23 === 0 ? 60 : 0);
            pixels[at + 1] = 128 + 100 * Math.cos(y / 11 + x / 40);
            pixels[at + 2] = (x * 3 + y * 5) % 256;
            pixels[at + 3] = 255;
        }
    }
    return pixels;
}

const concatenate = (...parts) => {
    const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        joined.set(part, at);
        at += part.length;
    }
    return joined;
};

// Byte arrays are compared with this and not with deepEqual, which prints
// both arrays in full when they differ.
const sameBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const u16 = (value) => Uint8Array.of(value >> 8, value & 0xff);
const u32 = (value) =>
    Uint8Array.of(value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
const segment = (marker, data) =>
    concatenate(Uint8Array.of(0xff, marker), u16(data.length + 2), data);

// Insert segments after the start of image marker of a JPEG file.
const withSegments = (jpeg, ...segments) =>
    concatenate(jpeg.subarray(0, 2), ...segments, jpeg.subarray(2));

// This is a big endian Exif block with an orientation, the pixel size of the
// image and a JPEG thumbnail that ends the block.
function exifWithThumbnail(orientation, thumbnail) {
    const entry = (tag, type, value) => concatenate(u16(tag), u16(type), u32(1), value);
    const short = (value) => concatenate(u16(value), u16(0));
    const primaryAt = 8;
    const detailAt = primaryAt + 2 + 2 * 12 + 4;
    const thumbnailDirectoryAt = detailAt + 2 + 2 * 12 + 4;
    const thumbnailAt = thumbnailDirectoryAt + 2 + 2 * 12 + 4;
    return concatenate(
        ascii('Exif\0\0'),
        ascii('MM'),
        u16(42),
        u32(primaryAt),
        u16(2),
        entry(0x0112, 3, short(orientation)),
        entry(0x8769, 4, u32(detailAt)),
        u32(thumbnailDirectoryAt),
        u16(2),
        entry(0xa002, 4, u32(WIDTH)),
        entry(0xa003, 4, u32(HEIGHT)),
        u32(0),
        u16(2),
        entry(0x0201, 4, u32(thumbnailAt)),
        entry(0x0202, 4, u32(thumbnail.length)),
        u32(0),
        thumbnail
    );
}

function crop(file, rectangle, options = {}) {
    const result = codec.crop(wasm, file, rectangle);
    const built = metadata.buildOutput({
        stream: result.stream,
        segments: result.segments,
        sourceBytes: file,
        sourcePictureEnd: result.pictureEnd,
        width: rectangle.width,
        height: rectangle.height,
        dropKinds: options.dropKinds ?? [],
        thumbnails: options.thumbnails ?? 'redraw',
        trailing: options.trailing ?? 'drop',
        drawThumbnail: metadata.thumbnailDrawer(
            (side) => codec.render(wasm, result.stream, side, side),
            (pixels, width, height, quality, jfif) =>
                codec.encode(wasm, pixels, width, height, quality, jfif)
        ),
    });
    return {...built, scanLayoutCopied: result.scanLayoutCopied};
}

const decode = (file) => codec.render(wasm, file, 65535, 65535);

// Compare a decoded crop with the same region of the decoded source. The
// outermost pixels are left out, because a decoder smooths chroma across block
// edges, and at the border of a crop the neighbouring blocks are gone.
function assertSamePixels(source, cropped, rectangle) {
    assert.equal(cropped.width, rectangle.width);
    assert.equal(cropped.height, rectangle.height);
    const margin = 2;
    for (let y = margin; y < rectangle.height - margin; y++) {
        for (let x = margin; x < rectangle.width - margin; x++) {
            const a = ((y + rectangle.top) * source.width + x + rectangle.left) * 4;
            const b = (y * cropped.width + x) * 4;
            for (let c = 0; c < 3; c++) {
                assert
                    .equal(cropped.pixels[b + c], source.pixels[a + c], `pixel ${x}, ${y} differs`);
            }
        }
    }
}

const plain = codec.encode(wasm, testPixels(), WIDTH, HEIGHT, 90, true);
const header = codec.readHeader(wasm, plain).image;
assert.deepEqual(
    [header.width, header.height, header.gridWidth, header.gridHeight],
    [WIDTH, HEIGHT, 16, 16]
);

// The pixels of a crop are the pixels of the source.
{
    const source = decode(plain);
    for (const rectangle
             of [{left: 0, top: 0, width: WIDTH, height: HEIGHT},
                 {left: 32, top: 16, width: 150, height: 101},
                 {left: 320, top: 240, width: 11, height: 5},
                 {left: 16, top: 0, width: 1, height: HEIGHT},
    ]) {
        const {bytes, scanLayoutCopied} = crop(plain, rectangle);
        assert.ok(scanLayoutCopied);
        assertSamePixels(source, decode(bytes), rectangle);
    }
    assert.throws(
        () => codec.crop(wasm, plain, {left: 8, top: 0, width: 50, height: 50}),
        codec.JpegError
    );
    assert.throws(
        () => codec.crop(wasm, plain, {left: 0, top: 0, width: WIDTH + 1, height: 50}),
        codec.JpegError
    );
}

// Exif keeps its orientation, gets the new size and a thumbnail of the crop.
{
    const oldThumbnail =
        codec.encode(wasm, decode(plain).pixels, WIDTH, HEIGHT, 60, false).subarray(0, 4000);
    const file = withSegments(plain, segment(0xe1, exifWithThumbnail(6, oldThumbnail)));
    const rectangle = {left: 48, top: 32, width: 200, height: 120};

    const contents =
        metadata.describeContents(codec.readWhole(wasm, file).segments, new Uint8Array(0));
    assert.equal(contents.orientation, 6);
    assert.deepEqual(contents.thumbnails, ['Exif']);

    const {bytes, warnings} = crop(file, rectangle);
    const segments = codec.readWhole(wasm, bytes).segments;
    assert.equal(metadata.readOrientation(segments), 6);
    const exif = segments.find((s) => metadata.segmentKind(s) === 'exif').data;
    const view = new DataView(exif.buffer, exif.byteOffset + 6);
    assert.equal(view.getUint32(8 + 2 + 2 * 12 + 4 + 2 + 8), rectangle.width);
    assert.equal(view.getUint32(8 + 2 + 2 * 12 + 4 + 2 + 12 + 8), rectangle.height);
    const thumbnailAt = view.getUint32(8 + 2 * (2 + 2 * 12 + 4) + 2 + 8);
    const thumbnailLength = view.getUint32(8 + 2 * (2 + 2 * 12 + 4) + 2 + 12 + 8);
    const thumbnail = decode(exif.subarray(6 + thumbnailAt, 6 + thumbnailAt + thumbnailLength));
    assert.deepEqual([thumbnail.width, thumbnail.height], [200, 120]);
    assert.deepEqual(warnings, []);
    assertSamePixels(decode(file), decode(bytes), rectangle);

    // Dropping Exif leaves a block that holds the orientation and nothing else.
    const stripped = crop(file, rectangle, {dropKinds: ['exif']});
    const left = codec.readWhole(
                          wasm,
                          stripped.bytes
    ).segments.filter((s) => metadata.segmentKind(s) === 'exif');
    assert.equal(left.length, 1);
    assert.equal(left[0].data.length, 32);
    assert.equal(metadata.readOrientation(left), 6);

    // Asking to keep the thumbnail leaves its bytes alone.
    const untouched = crop(file, rectangle, {thumbnails: 'keep'});
    const keptExif = codec.readWhole(wasm, untouched.bytes)
                         .segments.find((s) => metadata.segmentKind(s) === 'exif')
                         .data;
    assert.ok(sameBytes(keptExif.subarray(6 + thumbnailAt), oldThumbnail));
}

// Data after the image is left out unless asked for, and an MPF index
// that points into it is moved to match.
{
    const second = codec.encode(wasm, testPixels(), WIDTH, HEIGHT, 30, true);
    const mpf = (firstSize, secondOffset) => concatenate(
        ascii('MPF\0'),
        ascii('MM'),
        u16(42),
        u32(8),
        u16(3),
        u16(0xb000),
        u16(7),
        u32(4),
        ascii('0100'),
        u16(0xb001),
        u16(4),
        u32(1),
        u32(2),
        u16(0xb002),
        u16(7),
        u32(32),
        u32(50),
        u32(0),
        u32(0x20030000),
        u32(firstSize),
        u32(0),
        u32(0),
        u32(0),
        u32(second.length),
        u32(secondOffset),
        u32(0)
    );
    const firstSize = plain.length + 4 + mpf(0, 0).length;
    // Offsets in the index count from the TIFF header, which follows the start
    // of image marker, the JFIF segment, the segment header and the signature.
    const base = 2 + 18 + 4 + 4;
    const main = concatenate(
        plain.subarray(0, 20),
        segment(0xe2, mpf(firstSize, firstSize - base)),
        plain.subarray(20)
    );
    const file = concatenate(main, second);
    assert.equal(main.length, firstSize);

    const whole = codec.readWhole(wasm, file);
    assert.equal(whole.pictureEnd, firstSize);
    const contents = metadata.describeContents(whole.segments, file.subarray(whole.pictureEnd));
    assert.deepEqual(contents.trailing, {size: second.length, extraPictures: 1});

    const rectangle = {left: 16, top: 16, width: 100, height: 100};
    const dropped = crop(file, rectangle);
    assert.ok(!codec.readWhole(wasm, dropped.bytes)
                   .segments.some((s) => metadata.segmentKind(s) === 'mpf'));
    assert.deepEqual([...dropped.bytes.subarray(-2)], [0xff, 0xd9]);
    assert.equal(codec.readWhole(wasm, dropped.bytes).pictureEnd, dropped.bytes.length);

    const kept = crop(file, rectangle, {trailing: 'keep'});
    const end = codec.readWhole(wasm, kept.bytes).pictureEnd;
    assert.ok(sameBytes(kept.bytes.subarray(end), second));
    const index = codec.readWhole(wasm, kept.bytes)
                      .segments.find((s) => metadata.segmentKind(s) === 'mpf')
                      .data;
    const view = new DataView(index.buffer, index.byteOffset + 4);
    assert.equal(view.getUint32(50 + 4), end);
    assert.equal(base + view.getUint32(50 + 16 + 8), end);
}

// The optimizer changes how the data is packed and nothing else. The same
// decoder gives the same pixels for both files, edges included, because both
// hold the same coefficients.
{
    const rectangle = {left: 32, top: 16, width: 250, height: 201};
    const {stream} = codec.crop(wasm, plain, rectangle);
    const packed = codec.optimize(optimizer, stream);
    assert.ok(packed.length < stream.length);
    assert.ok(codec.readHeader(wasm, packed).image.progressive);
    assert.equal(codec.readWhole(wasm, packed).segments.length, 0);
    assert.ok(sameBytes(decode(packed).pixels, decode(stream).pixels));
    assert.throws(() => codec.optimize(optimizer, plain.subarray(0, 100)), codec.JpegError);
}

// The header of a file ends after the segment that starts the first scan,
// and reading only that far tells as much about the image as reading the
// whole file does. A piece that stops short of that point has no length to
// give.
{
    const end = metadata.headerLength(plain);
    assert.ok(end > 0 && end < plain.length);
    assert.deepEqual(codec.readHeader(wasm, plain.subarray(0, end)).image, header);
    assert.equal(metadata.headerLength(plain.subarray(0, end - 1)), null);
    assert.equal(metadata.headerLength(plain.subarray(0, 3)), null);
}

// Several files are described as one, with the groups in their usual order.
{
    const group = (kind, size) => ({kind, title: kind, detail: '', size});
    const together = metadata.describeTogether([
        {orientation: 1, groups: [group('xmp', 10)], thumbnails: ['XMP'], trailing: null},
        {
            orientation: 1,
            groups: [group('exif', 5), group('xmp', 7)],
            thumbnails: ['Exif'],
            trailing: null
        },
    ]);
    assert.deepEqual(
        together.groups.map(({kind, size, detail}) => [kind, size, detail]),
        [['exif', 5, 'In 1 of 2 files'], ['xmp', 17, 'In every file']]
    );
    assert.deepEqual(together.thumbnails, ['Exif', 'XMP']);
}

// Sizes are written in binary units to three significant figures, and a
// size never shows as 1024 of a unit.
{
    const KiB = 1024;
    const MiB = 1024 * KiB;
    const GiB = 1024 * MiB;
    for (const [count, text] of [
             [0, '0 B'],
             [1, '1 B'],
             [1023, '1023 B'],
             [KiB, '1.00 KiB'],
             [1536, '1.50 KiB'],
             [10 * KiB - 6, '9.99 KiB'],
             [10 * KiB - 5, '10.0 KiB'],
             [10 * KiB, '10.0 KiB'],
             [100 * KiB - 52, '99.9 KiB'],
             [100 * KiB - 51, '100 KiB'],
             [1023 * KiB, '1023 KiB'],
             [1023.5 * KiB - 1, '1023 KiB'],
             [1023.5 * KiB, '1.00 MiB'],
             [MiB - 1, '1.00 MiB'],
             [MiB, '1.00 MiB'],
             [5 * MiB + 300 * KiB, '5.29 MiB'],
             [38.1 * MiB, '38.1 MiB'],
             [865 * MiB, '865 MiB'],
             [GiB - 1, '1.00 GiB'],
             [4 * GiB, '4.00 GiB'],
             [1024 * GiB, '1.00 TiB'],
             [5000 * 1024 * GiB, '5000 TiB'],
    ]) {
        assert.equal(metadata.formatBytes(Math.floor(count)), text, String(count));
    }
}

console.log('crop, metadata and optimizer hold');
