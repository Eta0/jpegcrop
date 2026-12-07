// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file holds the calls into the site's two WebAssembly modules.
// jpegcrop.wasm is a build of libjpeg-turbo that reads, crops, decodes and
// encodes. jpegopt.wasm is a build of mozjpeg that repacks the data of a JPEG
// for size. Each function below takes its compiled module as the first
// argument.
//
// Every function here creates its own WebAssembly instance and lets it go
// when it returns. The C code in the module never frees memory and reports
// an error by calling an import that throws, which leaves its instance in an
// unknown state, so an instance is used for one job only.

export class JpegError extends Error {}

const textDecoder = new TextDecoder();

function instantiate(wasmModule) {
    const warnings = [];
    let memory = null;

    const readText = (address) => {
        const bytes = new Uint8Array(memory.buffer);
        let end = address;
        while (bytes[end] !== 0) {
            end++;
        }
        return textDecoder.decode(bytes.subarray(address, end));
    };

    const instance = new WebAssembly.Instance(wasmModule, {
        env: {
            fail(address) {
                throw new JpegError(readText(address));
            },
            warn(address) {
                warnings.push(readText(address));
            },
        },
    });
    const calls = instance.exports;
    memory = calls.memory;

    return {
        calls,
        warnings,

        // Read a zero terminated string from the instance.
        text: readText,

        // Copy bytes into the instance and return their address there.
        load(bytes) {
            const address = calls.allocate(bytes.length);
            new Uint8Array(memory.buffer, address, bytes.length).set(bytes);
            return address;
        },

        // Copy bytes out of the instance. The memory buffer is looked up on each
        // call because growing the memory replaces it.
        copy(address, length) {
            return new Uint8Array(memory.buffer.slice(address, address + length));
        },
    };
}

function describeImage(instance) {
    const {calls} = instance;
    const components = [];
    for (let i = 0; i < calls.component_count(); i++) {
        components.push({
            horizontal: calls.horizontal_sampling(i),
            vertical: calls.vertical_sampling(i),
        });
    }

    return {
        width: calls.image_width(),
        height: calls.image_height(),
        gridWidth: calls.grid_width(),
        gridHeight: calls.grid_height(),
        components,
        colorSpace: instance.text(calls.color_space()),
        precision: calls.sample_precision(),
        progressive: calls.is_progressive() === 1,
        arithmetic: calls.is_arithmetic() === 1,
        restartInterval: calls.restart_interval(),
    };
}

// Read the application and comment segments collected by libjpeg-turbo,
// starting at the given position in its list.
function readSegments(instance, first = 0) {
    const {calls} = instance;
    const segments = [];
    for (let i = first; i < calls.segment_count(); i++) {
        segments.push({
            marker: calls.segment_marker(i),
            data: instance.copy(calls.segment_data(i), calls.segment_size(i)),
        });
    }
    return segments;
}

// Parse the headers of a JPEG file. This is quick, because it stops at the
// first scan.
export function readHeader(wasmModule, fileBytes) {
    const instance = instantiate(wasmModule);
    instance.calls.open_image(instance.load(fileBytes), fileBytes.length);
    return {
        image: describeImage(instance),
        segments: readSegments(instance),
        warnings: instance.warnings,
    };
}

// Read a whole JPEG file as a crop does, without writing anything.
// Besides the header facts this finds segments that sit between scans,
// counts the scans, locates the end of the image data and collects any
// warnings about damage.
export function readWhole(wasmModule, fileBytes) {
    const instance = instantiate(wasmModule);
    const {calls} = instance;
    calls.open_image(instance.load(fileBytes), fileBytes.length);
    calls.read_to_end();
    return {
        image: describeImage(instance),
        segments: readSegments(instance),
        scanCount: calls.scan_count(),
        pictureEnd: calls.picture_end(),
        warnings: instance.warnings,
    };
}

// Crop a JPEG file by copying coefficient blocks. The rectangle is in the
// stored orientation of the image and its left and top must be multiples of
// the grid size reported by readHeader.
//
// The returned stream is a complete JPEG without application or comment
// segments. The segments of the source file are returned next to it,
// untouched, for the caller to edit and put back.
export function crop(wasmModule, fileBytes, rectangle) {
    const instance = instantiate(wasmModule);
    const {calls} = instance;
    calls.open_image(instance.load(fileBytes), fileBytes.length);

    // The transform module of libjpeg-turbo rewrites the size fields of a
    // leading Exif segment in place, so the header segments are copied out
    // before the crop runs.
    const segments = readSegments(instance);

    calls.crop(rectangle.left, rectangle.top, rectangle.width, rectangle.height);
    segments.push(...readSegments(instance, segments.length));

    return {
        stream: instance.copy(calls.output_data(), calls.output_size()),
        segments,
        scanCount: calls.scan_count(),
        scanLayoutCopied: calls.scan_layout_copied() === 1,
        pictureEnd: calls.picture_end(),
        warnings: instance.warnings,
    };
}

// Decode a JPEG file to RGBA pixels at a size that fits inside the given box.
export function render(wasmModule, fileBytes, maxWidth, maxHeight) {
    const instance = instantiate(wasmModule);
    const {calls} = instance;
    calls.render(instance.load(fileBytes), fileBytes.length, maxWidth, maxHeight);
    return {
        width: calls.output_width(),
        height: calls.output_height(),
        pixels: instance.copy(calls.output_data(), calls.output_size()),
        warnings: instance.warnings,
    };
}

// Encode RGBA pixels as a baseline JPEG file.
export function encode(wasmModule, pixels, width, height, quality, withJfifHeader) {
    const instance = instantiate(wasmModule);
    const {calls} = instance;
    calls.encode(instance.load(pixels), width, height, quality, withJfifHeader ? 1 : 0);
    return instance.copy(calls.output_data(), calls.output_size());
}

// Rewrite the image data of a JPEG file in the smallest form found by mozjpeg,
// as progressive scans with fitted Huffman tables. The decoded image stays the
// same bit for bit. The file should have no application or comment segments,
// because none are copied.
export function optimize(optimizerModule, fileBytes) {
    const instance = instantiate(optimizerModule);
    const {calls} = instance;
    calls.optimize(instance.load(fileBytes), fileBytes.length);
    return instance.copy(calls.output_data(), calls.output_size());
}
