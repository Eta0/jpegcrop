// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file runs in a background thread and reads and crops the open file, so
// that the web page stays responsive while libjpeg-turbo works through a
// large image.
//
// The page sends one message for each job and tags it with a token that
// identifies the open file. Every reply repeats the token, which lets the page
// ignore replies about a file that has since been replaced.
//
//   open     { token, file }                read the file and keep its bytes
//   preview  { token, maxSide }             decode the file for display
//   crop     { token, rectangle, options }  write the cropped file, with the
//                                           image data optimized on request
//   probe    { file }                       read the header of a file
//
// Preview and crop work on the file most recently read by open. Either can be
// given a file of its own instead, which leaves the kept one as it was. That
// is how the page works through several files that share one crop rectangle.
//
// A job may also hold an id. The reply repeats the id, so the page can match
// each reply to its job.
//
// Replies have the types header, details, preview, cropped, probed and
// failed.

import * as codec from './codec.js';
import * as metadata from './metadata.js';
import {crc32} from './zip.js';

let wasmModule = null;
let optimizerModule = null;
let fileBytes = null;

async function loadWasm(file) {
    const response = await fetch(new URL(file, import.meta.url));
    if (!response.ok) {
        throw new Error(`Could not load ${file}, the server answered ${response.status}`);
    }
    // Compiling from the bytes works with any content type from the server,
    // unlike streaming compilation.
    return WebAssembly.compile(await response.arrayBuffer());
}

// Put a failure into words for the page. A message written by libjpeg-turbo is
// marked as such, so that the page can quote it instead of presenting it as
// its own.
function describeFailure(error) {
    if (error instanceof codec.JpegError) {
        return {message: error.message, fromLibrary: true};
    }
    if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
        return {
            message: 'The image needs more memory than this browser allows.',
            fromLibrary: false
        };
    }
    return {message: error.message || String(error), fromLibrary: false};
}

// Read a file, or the given number of bytes from its start. A file that was
// moved, changed or deleted after the user chose it cannot be read, and the
// browser reports that in words that differ from one browser to the next.
async function read(file, length = file.size) {
    try {
        return new Uint8Array(await file.slice(0, length).arrayBuffer());
    } catch {
        throw new Error(
            'The file could not be read from the disk. It may have been moved or changed.'
        );
    }
}

// Reject files that are impossible for this page to crop, judging by their
// first bytes.
function checkFormat(bytes) {
    if (!metadata.looksLikeJpeg(bytes)) {
        const format = metadata.otherPictureFormat(bytes);
        throw new Error(
            format ? `That file is ${format}. This page crops JPEG files.` :
                     'That file is not a JPEG.'
        );
    }
    if (metadata.isLosslessJpeg(bytes)) {
        throw new Error(
            'That file is a lossless JPEG. It has no DCT blocks to copy, so this page cannot crop it.'
        );
    }
}

async function open(token, file) {
    const candidate = await read(file);
    checkFormat(candidate);

    // The header is enough to show the image and start a selection. A new file
    // replaces the open one only after its header has been read, so a failed
    // attempt leaves the previous image in place.
    const header = codec.readHeader(wasmModule, candidate);
    fileBytes = candidate;
    postMessage({
        type: 'header',
        token,
        image: header.image,
        contents: metadata.describeContents(header.segments, new Uint8Array(0)),
    });

    // Reading to the end finds the data after the image and any damage.
    const whole = codec.readWhole(wasmModule, fileBytes);
    postMessage({
        type: 'details',
        token,
        contents: metadata.describeContents(whole.segments, fileBytes.subarray(whole.pictureEnd)),
        scanCount: whole.scanCount,
        warnings: whole.warnings,
    });
}

// The header of a camera image is a small part of the file, so a probe
// reads this much from the start and goes back for more only when the header
// turns out to be longer.
const PROBE_READ = 256 * 1024;

// Read the header of a file without reading the rest of it, and report the
// same header facts as open does. The page probes every file of a set before
// it decides which of them can share a crop.
async function probe(id, file) {
    let bytes = null;
    let headerEnd = null;
    for (let length = PROBE_READ; headerEnd === null; length *= 4) {
        bytes = await read(file, Math.min(length, file.size));
        checkFormat(bytes);
        headerEnd = metadata.headerLength(bytes);
        // A header that has no end in the whole file is left for libjpeg-turbo
        // to describe.
        if (headerEnd === null && bytes.length === file.size) {
            headerEnd = bytes.length;
        }
    }

    const header = codec.readHeader(wasmModule, bytes.subarray(0, headerEnd));
    postMessage({
        type: 'probed',
        id,
        image: header.image,
        contents: metadata.describeContents(header.segments, new Uint8Array(0)),
    });
}

function preview(token, bytes, maxSide) {
    const picture = codec.render(wasmModule, bytes, maxSide, maxSide);
    postMessage(
        {
            type: 'preview',
            token,
            width: picture.width,
            height: picture.height,
            pixels: picture.pixels.buffer
        },
        [picture.pixels.buffer]
    );
}

// Pack the cropped image again for size and return whichever of the two is
// smaller. A source with arithmetic coding is already smaller than any output
// of the optimizer, because the optimizer writes Huffman coding, which is
// larger but displays in every browser. A failure of the optimizer costs only
// the saving, so it becomes a warning.
function smallerOf(stream, warnings) {
    try {
        const packed = codec.optimize(optimizerModule, stream);
        return packed.length < stream.length ? packed : stream;
    } catch (error) {
        warnings.push(
            'The image data could not be optimized, so the plain crop was saved. ' +
            `The optimizer reported “${describeFailure(error).message}”.`
        );
        return stream;
    }
}

function crop(job, sourceBytes) {
    const {rectangle, options} = job;
    const result = codec.crop(wasmModule, sourceBytes, rectangle);
    const warnings = [];
    const stream = options.optimize ? smallerOf(result.stream, warnings) : result.stream;

    const drawThumbnail = metadata.thumbnailDrawer(
        (side) => codec.render(wasmModule, stream, side, side),
        (pixels, width, height, quality, withJfifHeader) =>
            codec.encode(wasmModule, pixels, width, height, quality, withJfifHeader)
    );

    const built = metadata.buildOutput({
        stream,
        segments: result.segments,
        sourceBytes,
        sourcePictureEnd: result.pictureEnd,
        width: rectangle.width,
        height: rectangle.height,
        dropKinds: options.dropKinds,
        thumbnails: options.thumbnails,
        trailing: options.trailing,
        drawThumbnail,
    });

    postMessage(
        {
            type: 'cropped',
            token: job.token,
            id: job.id,
            bytes: built.bytes.buffer,
            // A ZIP archive stores this checksum next to each file.
            checksum: options.checksum ? crc32(built.bytes) : null,
            warnings: [...warnings, ...built.warnings],
            // These are libjpeg-turbo's warnings about the source, raised when
            // a file is damaged.
            damage: result.warnings,
            // An optimized file has a scan layout of its own, by request.
            scanLayoutCopied: result.scanLayoutCopied || stream !== result.stream,
        },
        [built.bytes.buffer]
    );
}

// Jobs run one after another, in order of arrival.
let queue = Promise.resolve();

addEventListener('message', (event) => {
    const job = event.data;
    queue = queue.then(async () => {
        try {
            wasmModule ??= await loadWasm('jpegcrop.wasm');
            if (job.type === 'crop' && job.options.optimize) {
                optimizerModule ??= await loadWasm('jpegopt.wasm');
            }
            if (job.type === 'open') {
                await open(job.token, job.file);
            }
            if (job.type === 'probe') {
                await probe(job.id, job.file);
            }
            if (job.type === 'preview') {
                preview(job.token, job.file ? await read(job.file) : fileBytes, job.maxSide);
            }
            if (job.type === 'crop') {
                crop(job, job.file ? await read(job.file) : fileBytes);
            }
        } catch (error) {
            postMessage({
                type: 'failed',
                token: job.token,
                id: job.id,
                during: job.type,
                ...describeFailure(error)
            });
        }
    });
});
