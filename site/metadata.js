// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file handles everything in a JPEG file other than the image data, and
// it decides how a crop affects each part.
//
// The crop itself is done by libjpeg-turbo, which hands over the application
// and comment segments of the source file as a list and writes the cropped
// image without any. This module decides which segments go back, edits the few
// that describe the uncropped image, and joins segments, image and any data
// after the image into the output file. It also sorts the contents of a file
// into groups for the user to keep or leave out.
//
// Three things in a file go stale when the image is cropped.
//
// - Size fields in Exif, which are updated.
// - Embedded thumbnails, which still show the whole frame. They can sit in
//   Exif, in a JFIF or JFXX segment, in a Photoshop resource block or in XMP.
// - Data after the end of the image, which is where cameras and phones put
//   preview images, HDR gain maps and motion clips of the whole frame. An
//   MPF segment in the header may index it by file offset.

const MARKER_APP0 = 0xe0;
const MARKER_APP1 = 0xe1;
const MARKER_APP2 = 0xe2;
const MARKER_APP13 = 0xed;
const MARKER_APP14 = 0xee;
const MARKER_COMMENT = 0xfe;
const MARKER_SOI = 0xd8;
const MARKER_EOI = 0xd9;
const MARKER_SOS = 0xda;

// A segment length field is 16 bits wide and counts itself.
const MAX_SEGMENT_DATA = 65533;

const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

const SIGNATURE = {
    jfif: ascii('JFIF\0'),
    jfxx: ascii('JFXX\0'),
    exif: ascii('Exif\0\0'),
    xmp: ascii('http://ns.adobe.com/xap/1.0/\0'),
    extendedXmp: ascii('http://ns.adobe.com/xmp/extension/\0'),
    icc: ascii('ICC_PROFILE\0'),
    mpf: ascii('MPF\0'),
    photoshop: ascii('Photoshop 3.0\0'),
    adobe: ascii('Adobe'),
};

const TAG = {
    imageWidth: 0x0100,
    imageHeight: 0x0101,
    compression: 0x0103,
    stripOffsets: 0x0111,
    orientation: 0x0112,
    stripByteCounts: 0x0117,
    thumbnailOffset: 0x0201,
    thumbnailLength: 0x0202,
    exifIfd: 0x8769,
    pixelWidth: 0xa002,
    pixelHeight: 0xa003,
    mpfImageCount: 0xb001,
    mpfEntries: 0xb002,
};

const TIFF_SHORT = 3;
const TIFF_LONG = 4;

// These are the two Photoshop image resources that hold a thumbnail. The first
// is the Photoshop 4 format, and the second has been in use ever since.
const PHOTOSHOP_THUMBNAIL_OLD = 0x0409;
const PHOTOSHOP_THUMBNAIL = 0x040c;
const PHOTOSHOP_THUMBNAIL_HEADER_SIZE = 28;

// Thumbnails are redrawn at the first of these JPEG quality settings whose
// output fits the space available.
const THUMBNAIL_QUALITIES = [85, 75, 65, 50, 35, 20];
const DEFAULT_THUMBNAIL_SIDE = 160;

class FormatError extends Error {}

function startsWith(bytes, prefix, at = 0) {
    if (bytes.length < at + prefix.length) {
        return false;
    }
    for (let i = 0; i < prefix.length; i++) {
        if (bytes[at + i] !== prefix[i]) {
            return false;
        }
    }
    return true;
}

function indexOfBytes(bytes, pattern, from = 0) {
    for (let i = from; i + pattern.length <= bytes.length; i++) {
        if (startsWith(bytes, pattern, i)) {
            return i;
        }
    }
    return -1;
}

function concatenate(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const joined = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        joined.set(part, at);
        at += part.length;
    }
    return joined;
}

// Write a number of bytes for the user, in binary units, where each unit is
// 1024 of the one before, and to three significant figures.
export function formatBytes(count) {
    const units = ['KiB', 'MiB', 'GiB', 'TiB'];
    let value = count / 1024;
    let unit = 0;
    if (count < 1024) {
        return `${count} B`;
    }
    // A value that would be written as 1024 goes to the next unit as 1.00.
    while (value >= 1023.5 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    // The limits are where rounding to the digits of one range would give a
    // number that belongs to the next.
    const digits = value < 9.995 ? 2 : value < 99.95 ? 1 : 0;
    return `${value.toFixed(digits)} ${units[unit]}`;
}


// File structure

// Step through the segments of a JPEG file from the start of image marker up
// to the first scan. Each step yields the marker byte and where the segment
// data lies. The walk ends without complaint where the structure stops making
// sense.
function* headerSegments(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== MARKER_SOI) {
        return;
    }
    let at = 2;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) {
            return;
        }
        // Any number of 0xFF fill bytes may precede a marker.
        while (at + 1 < bytes.length && bytes[at + 1] === 0xff) {
            at++;
        }
        if (at + 4 > bytes.length) {
            return;
        }
        const marker = bytes[at + 1];
        if (marker === MARKER_SOS || marker === MARKER_EOI) {
            return;
        }
        // Restart markers and the TEM marker stand alone, without a length.
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            at += 2;
            continue;
        }
        const length = (bytes[at + 2] << 8) | bytes[at + 3];
        if (length < 2 || at + 2 + length > bytes.length) {
            return;
        }
        yield {marker, dataStart: at + 4, dataLength: length - 2};
        at += 2 + length;
    }
}

// Find where the header of a JPEG file ends, which is right after the segment
// that starts the first scan. The result is null when the bytes stop before
// that point or stop making sense. A caller that holds only the start of a
// file reads further and tries again.
export function headerLength(bytes) {
    let at = 2;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) {
            return null;
        }
        const marker = bytes[at + 1];
        if (marker === 0xff) {
            at++;
        } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            at += 2;
        } else {
            const length = (bytes[at + 2] << 8) | bytes[at + 3];
            const end = at + 2 + length;
            if (marker === MARKER_EOI || length < 2) {
                return null;
            }
            if (marker === MARKER_SOS) {
                return end <= bytes.length ? end : null;
            }
            at = end;
        }
    }
    return null;
}

// Find the start of frame segment, which says how the image is coded and
// how large it is.
function findFrame(bytes) {
    for (const segment of headerSegments(bytes)) {
        const m = segment.marker;
        const isFrame = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
        if (isFrame && segment.dataLength >= 6) {
            const at = segment.dataStart;
            return {
                marker: m,
                height: (bytes[at + 1] << 8) | bytes[at + 2],
                width: (bytes[at + 3] << 8) | bytes[at + 4],
            };
        }
    }
    return null;
}

export function looksLikeJpeg(bytes) {
    return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === MARKER_SOI && bytes[2] === 0xff;
}

// Identify the format of a file that is not a JPEG from its first bytes, and
// give the format's name with its article. The result is null for anything
// else.
export function otherPictureFormat(bytes) {
    const text = (at, length) => String.fromCharCode(...bytes.subarray(at, at + length));
    if (startsWith(bytes, Uint8Array.of(0x89, 0x50, 0x4e, 0x47))) {
        return 'a PNG';
    }
    if (text(0, 3) === 'GIF') {
        return 'a GIF';
    }
    if (text(0, 2) === 'BM') {
        return 'a BMP';
    }
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') {
        return 'a WebP';
    }
    if (text(0, 4) === 'II*\0' || text(0, 4) === 'MM\0*') {
        return 'a TIFF';
    }
    if (text(4, 4) === 'ftyp') {
        const brand = text(8, 4);
        if (brand === 'avif' || brand === 'avis') {
            return 'an AVIF';
        }
        if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand)) {
            return 'a HEIC';
        }
    }
    if (startsWith(bytes, Uint8Array.of(0xff, 0x0a)) || text(4, 4) === 'JXL ') {
        return 'a JPEG XL';
    }
    return null;
}

// Lossless JPEG predicts each sample from its neighbours and has no DCT
// coefficient blocks, so there is nothing for a coefficient crop to copy.
export function isLosslessJpeg(bytes) {
    const frame = findFrame(bytes);
    return frame !== null && [0xc3, 0xc7, 0xcb, 0xcf].includes(frame.marker);
}


// Segment kinds

// Classify a segment as one of the kinds offered to the user for keeping or
// dropping.
export function segmentKind(segment) {
    const {marker, data} = segment;
    if (marker === MARKER_COMMENT) {
        return 'comment';
    }
    if (marker === MARKER_APP0 && startsWith(data, SIGNATURE.jfif)) {
        return 'jfif';
    }
    if (marker === MARKER_APP0 && startsWith(data, SIGNATURE.jfxx)) {
        return 'jfxx';
    }
    if (marker === MARKER_APP1 && startsWith(data, SIGNATURE.exif)) {
        return 'exif';
    }
    if (marker === MARKER_APP1 && startsWith(data, SIGNATURE.xmp)) {
        return 'xmp';
    }
    if (marker === MARKER_APP1 && startsWith(data, SIGNATURE.extendedXmp)) {
        return 'xmp';
    }
    if (marker === MARKER_APP2 && startsWith(data, SIGNATURE.icc)) {
        return 'icc';
    }
    if (marker === MARKER_APP2 && startsWith(data, SIGNATURE.mpf)) {
        return 'mpf';
    }
    if (marker === MARKER_APP13 && startsWith(data, SIGNATURE.photoshop)) {
        return 'photoshop';
    }
    if (marker === MARKER_APP14 && startsWith(data, SIGNATURE.adobe)) {
        return 'adobe';
    }
    return 'other';
}

// The user may drop these kinds. JFIF and Adobe segments tell a decoder how to
// interpret the sample values, so they always stay. JFXX and MPF segments
// follow the thumbnail and trailing data choices instead. Each has a title and
// a hint to show beside its tick box.
const OPTIONAL_KINDS = [
    {kind: 'exif', title: 'Exif', hint: 'Camera settings, date and location'},
    {kind: 'icc', title: 'ICC colour profile', hint: 'Tells viewers how to show the colours'},
    {kind: 'xmp', title: 'XMP', hint: 'Descriptions, ratings and edit history'},
    {kind: 'photoshop', title: 'Photoshop and IPTC', hint: 'Captions, keywords and credits'},
    {kind: 'comment', title: 'Comment', hint: ''},
    {kind: 'other', title: 'Other application data', hint: ''},
];

function printableSignature(data) {
    let text = '';
    for (let i = 0; i < Math.min(data.length, 12); i++) {
        if (data[i] < 0x20 || data[i] > 0x7e) {
            break;
        }
        text += String.fromCharCode(data[i]);
    }
    return text.trim();
}

function describeOther(segments) {
    const labels = new Set();
    for (const {marker, data} of segments) {
        const signature = printableSignature(data);
        labels.add(
            signature ? `APP${marker - MARKER_APP0} ${signature}` : `APP${marker - MARKER_APP0}`
        );
    }
    return [...labels].join(', ');
}

function describeComment(segments) {
    const text = new TextDecoder('utf-8', {fatal: false})
                     .decode(segments[0].data)
                     .replace(/[\u0000-\u001f�]+/g, ' ')
                     .trim();
    return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

// Describe what a file holds besides its image, for display before a crop.
// The segments are those of the source file and trailing is the data after
// its end of image marker.
export function describeContents(segments, trailing) {
    const groups = [];
    for (const {kind, title, hint} of OPTIONAL_KINDS) {
        const members = segments.filter((segment) => segmentKind(segment) === kind);
        if (members.length === 0) {
            continue;
        }
        let detail = hint;
        if (kind === 'other') {
            detail = describeOther(members);
        }
        if (kind === 'comment') {
            detail = describeComment(members);
        }
        groups.push({
            kind,
            title,
            detail,
            size: members.reduce((sum, segment) => sum + segment.data.length + 4, 0),
        });
    }

    const thumbnails = [];
    for (const segment of segments) {
        const kind = segmentKind(segment);
        if (kind === 'exif' && exifHasThumbnail(segment.data)) {
            thumbnails.push('Exif');
        }
        if (kind === 'jfif' && jfifThumbnailSize(segment.data) > 0) {
            thumbnails.push('JFIF');
        }
        if (kind === 'jfxx') {
            thumbnails.push('JFXX');
        }
        if (kind === 'xmp' && findXmpThumbnails(segment.data) !== null) {
            thumbnails.push('XMP');
        }
    }
    if (photoshopHasThumbnail(segments)) {
        thumbnails.push('Photoshop');
    }

    let extraPictures = 0;
    const mpf = segments.find((segment) => segmentKind(segment) === 'mpf');
    if (mpf) {
        try {
            extraPictures = Math.max(0, readMpfEntries(mpf.data).length - 1);
        } catch (error) {
            if (!isFormatProblem(error)) {
                throw error;
            }
        }
    }

    return {
        orientation: readOrientation(segments),
        groups,
        thumbnails: [...new Set(thumbnails)],
        trailing: trailing.length > 0 ? {size: trailing.length, extraPictures} : null,
    };
}

// Describe the contents of several files as one, for choices that apply to
// all of them. Each group says in how many of the files it occurs and how
// large it is in all. The descriptions come from the headers of the files,
// so they say nothing about data after the images.
export function describeTogether(list) {
    const groups = [];
    for (const {kind, title} of OPTIONAL_KINDS) {
        const found =
            list.flatMap((contents) => contents.groups.filter((group) => group.kind === kind));
        if (found.length === 0) {
            continue;
        }
        groups.push({
            kind,
            title,
            detail: found.length === list.length ? 'In every file' :
                                                   `In ${found.length} of ${list.length} files`,
            size: found.reduce((sum, group) => sum + group.size, 0),
        });
    }
    const places = ['Exif', 'JFIF', 'JFXX', 'XMP', 'Photoshop'];
    return {
        orientation: list[0].orientation,
        groups,
        thumbnails:
            places.filter((place) => list.some((contents) => contents.thumbnails.includes(place))),
        trailing: null,
    };
}

// TIFF structures, used by both Exif and MPF

function isFormatProblem(error) {
    return error instanceof FormatError || error instanceof RangeError;
}

// This class is a view of a TIFF structure that starts some way into a byte
// array. Offsets inside a TIFF structure count from its first byte. A read or
// a write outside the array throws a RangeError, and callers take that error
// as a sign of a damaged structure.
class Tiff {
    constructor(bytes, start) {
        this.start = start;
        this.length = bytes.length - start;
        this.view = new DataView(bytes.buffer, bytes.byteOffset + start, this.length);
        const byteOrder = this.view.getUint16(0);
        if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) {
            throw new FormatError('bad byte order');
        }
        this.littleEndian = byteOrder === 0x4949;
        if (this.u16(2) !== 42) {
            throw new FormatError('bad TIFF signature');
        }
    }

    u16(at) {
        return this.view.getUint16(at, this.littleEndian);
    }

    u32(at) {
        return this.view.getUint32(at, this.littleEndian);
    }

    setU16(at, value) {
        this.view.setUint16(at, value, this.littleEndian);
    }

    setU32(at, value) {
        this.view.setUint32(at, value, this.littleEndian);
    }

    // Read the directory at an offset. Each entry records where its value
    // field lies so that the value can be rewritten in place.
    directory(at) {
        if (at < 8) {
            throw new FormatError('directory offset inside the header');
        }
        const count = this.u16(at);
        const entries = [];
        for (let i = 0; i < count; i++) {
            const entry = at + 2 + i * 12;
            entries.push({
                tag: this.u16(entry),
                type: this.u16(entry + 2),
                count: this.u32(entry + 4),
                field: entry + 8,
            });
        }
        const nextField = at + 2 + count * 12;
        return {entries, nextField, next: this.u32(nextField), start: at, end: nextField + 4};
    }

    // Read an entry that holds SHORT or LONG values. Up to four bytes of
    // values sit in the entry itself and longer lists sit at an offset.
    numbers(entry) {
        const size = entry.type === TIFF_SHORT ? 2 : entry.type === TIFF_LONG ? 4 : 0;
        if (size === 0) {
            return null;
        }
        const at = entry.count * size <= 4 ? entry.field : this.u32(entry.field);
        const values = [];
        for (let i = 0; i < entry.count; i++) {
            values.push(size === 2 ? this.u16(at + i * 2) : this.u32(at + i * 4));
        }
        return values;
    }

    number(directory, tag) {
        const entry = directory.entries.find((candidate) => candidate.tag === tag);
        if (!entry || entry.count !== 1) {
            return null;
        }
        const values = this.numbers(entry);
        return values ? values[0] : null;
    }

    // Overwrite a single SHORT or LONG value, when the directory has an entry
    // for the tag that can hold it.
    setNumber(directory, tag, value) {
        const entry = directory.entries.find((candidate) => candidate.tag === tag);
        if (!entry || entry.count !== 1) {
            return;
        }
        if (entry.type === TIFF_SHORT && value <= 0xffff) {
            this.setU16(entry.field, value);
        }
        if (entry.type === TIFF_LONG) {
            this.setU32(entry.field, value);
        }
    }
}


// Exif

// This function gives the part of an Exif structure relevant to this module.
// The primary directory describes the image and the directory linked after it,
// when there is one, describes an embedded thumbnail.
function openExif(data) {
    const tiff = new Tiff(data, SIGNATURE.exif.length);
    const primary = tiff.directory(tiff.u32(4));
    const detailOffset = tiff.number(primary, TAG.exifIfd);
    const detail = detailOffset ? tiff.directory(detailOffset) : null;
    const thumbnail = primary.next ? tiff.directory(primary.next) : null;
    return {tiff, primary, detail, thumbnail};
}

// This function says where the thumbnail data of an Exif structure lies. A
// thumbnail is nearly always a JPEG file in one piece, and old cameras wrote
// uncompressed strips.
function locateExifThumbnail(exif) {
    const {tiff, thumbnail} = exif;
    if (!thumbnail) {
        return null;
    }

    const offset = tiff.number(thumbnail, TAG.thumbnailOffset);
    const length = tiff.number(thumbnail, TAG.thumbnailLength);
    let ranges;
    let isJpeg = false;
    if (offset !== null && length !== null) {
        ranges = [{offset, length}];
        isJpeg = true;
    } else {
        const offsets = thumbnail.entries.find((entry) => entry.tag === TAG.stripOffsets);
        const lengths = thumbnail.entries.find((entry) => entry.tag === TAG.stripByteCounts);
        if (!offsets || !lengths || offsets.count !== lengths.count) {
            return null;
        }
        const offsetValues = tiff.numbers(offsets);
        const lengthValues = tiff.numbers(lengths);
        if (!offsetValues || !lengthValues) {
            return null;
        }
        ranges = offsetValues.map((value, i) => ({offset: value, length: lengthValues[i]}));
    }

    // Refuse to touch data that runs outside the structure or over one of the
    // directories read above. Writing there would corrupt the tags.
    const directories = [exif.primary, exif.detail, exif.thumbnail].filter(Boolean);
    for (const range of ranges) {
        if (range.length === 0 || range.offset < 8 || range.offset + range.length > tiff.length) {
            throw new FormatError('thumbnail outside the Exif structure');
        }
        for (const directory of directories) {
            if (range.offset < directory.end && directory.start < range.offset + range.length) {
                throw new FormatError('thumbnail overlaps a directory');
            }
        }
    }
    return {ranges, isJpeg};
}

function exifHasThumbnail(data) {
    let exif;
    try {
        exif = openExif(data);
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        return false;
    }
    try {
        return locateExifThumbnail(exif) !== null;
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        // The directories are readable but they point to a thumbnail outside
        // the structure or on top of a directory. It may still be an image, so
        // report a thumbnail and leave it to the crop to say how it fared.
        return true;
    }
}

// Read the Exif orientation as a number from 1 to 8. A viewer applies it when
// displaying the image. The first Exif segment that states one wins.
export function readOrientation(segments) {
    for (const segment of segments) {
        if (segmentKind(segment) !== 'exif') {
            continue;
        }
        try {
            const exif = openExif(segment.data);
            const value = exif.tiff.number(exif.primary, TAG.orientation);
            if (value !== null && value >= 1 && value <= 8) {
                return value;
            }
        } catch (error) {
            if (!isFormatProblem(error)) {
                throw error;
            }
        }
    }
    return 1;
}

// Build the smallest Exif segment that states an orientation. It stands in
// for a dropped Exif segment so that the image does not turn on its side.
function orientationOnlyExif(orientation) {
    return concatenate([
        SIGNATURE.exif,
        // This is a big endian TIFF header with the first directory at offset
        // 8.
        Uint8Array.of(0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08),
        // The directory has one entry, which is the orientation tag as a
        // single SHORT.
        Uint8Array.of(0x00, 0x01),
        Uint8Array
            .of(0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00),
        // There is no further directory.
        Uint8Array.of(0x00, 0x00, 0x00, 0x00),
    ]);
}

// Bring one Exif segment in line with the cropped image and return the new
// segment data. Anything that could not be done is added to warnings.
function editExif(original, job, warnings) {
    let data = original.slice();
    let exif;
    try {
        exif = openExif(data);
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        warnings.push(
            'The Exif block could not be read, so it was copied unchanged. ' +
            'Its size fields and any thumbnail in it still describe the whole frame.'
        );
        return original;
    }

    const {tiff, primary, detail} = exif;
    try {
        tiff.setNumber(primary, TAG.imageWidth, job.width);
        tiff.setNumber(primary, TAG.imageHeight, job.height);
        if (detail) {
            tiff.setNumber(detail, TAG.pixelWidth, job.width);
            tiff.setNumber(detail, TAG.pixelHeight, job.height);
        }
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
    }

    if (job.thumbnails === 'keep') {
        return data;
    }

    let location;
    try {
        location = locateExifThumbnail(exif);
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        warnings.push(
            'The Exif thumbnail is stored where it could not be edited safely. ' +
            'It was left unchanged and may still show the whole frame.'
        );
        return data;
    }
    if (location === null) {
        return data;
    }

    const first = location.ranges[0];
    const atEnd = location.ranges.length === 1 && first.offset + first.length === tiff.length;

    let replacement = null;
    if (job.thumbnails === 'redraw' && location.isJpeg) {
        const old = findFrame(
            data.subarray(tiff.start + first.offset, tiff.start + first.offset + first.length)
        );
        const side = old ? Math.max(old.width, old.height) : DEFAULT_THUMBNAIL_SIDE;
        const room = atEnd ? MAX_SEGMENT_DATA - tiff.start - first.offset : first.length;
        replacement = job.drawThumbnail(side, room, false);
    }

    for (const range of location.ranges) {
        data.fill(0, tiff.start + range.offset, tiff.start + range.offset + range.length);
    }

    if (replacement !== null) {
        if (atEnd) {
            data = concatenate([data.subarray(0, tiff.start + first.offset), replacement.bytes]);
            exif = openExif(data);
        } else {
            data.set(replacement.bytes, tiff.start + first.offset);
        }
        exif.tiff.setNumber(exif.thumbnail, TAG.thumbnailLength, replacement.bytes.length);
        exif.tiff.setNumber(exif.thumbnail, TAG.imageWidth, replacement.width);
        exif.tiff.setNumber(exif.thumbnail, TAG.imageHeight, replacement.height);
        return data;
    }

    // Unlink the thumbnail directory. Its tags stay in the block as unused
    // bytes, because moving anything would break offsets held elsewhere in
    // the block, such as those inside a maker note.
    tiff.setU32(primary.nextField, 0);
    if (atEnd) {
        data = data.slice(0, tiff.start + first.offset);
    }
    if (job.thumbnails === 'redraw') {
        warnings.push('The Exif thumbnail was removed, because it could not be redrawn in place.');
    }
    return data;
}


// JFIF and JFXX thumbnails

// A JFIF segment can end with an uncompressed thumbnail. This function gives
// its size in bytes, or zero when there is none.
function jfifThumbnailSize(data) {
    if (data.length < 14) {
        return 0;
    }
    return data[12] * data[13] * 3;
}

function stripJfifThumbnail(data) {
    const stripped = data.slice(0, 14);
    stripped[12] = 0;
    stripped[13] = 0;
    return stripped;
}

// A JFXX segment exists only to hold a thumbnail. Redraw it as the JPEG
// flavour of JFXX, or return null when it should go.
function redrawJfxx(job) {
    const room = MAX_SEGMENT_DATA - SIGNATURE.jfxx.length - 1;
    const thumbnail = job.drawThumbnail(DEFAULT_THUMBNAIL_SIDE, room, true);
    if (thumbnail === null) {
        return null;
    }
    return concatenate([SIGNATURE.jfxx, Uint8Array.of(0x10), thumbnail.bytes]);
}


// Photoshop image resources

// Split the data of a Photoshop resource block into its resources. A
// resource is a four character type, a numeric identifier, a name and data,
// with the name and the data each padded to an even length.
function parsePhotoshopResources(block) {
    const view = new DataView(block.buffer, block.byteOffset, block.length);
    const resources = [];
    let at = 0;
    while (at < block.length) {
        // Some writers pad the end of the block with zero bytes.
        if (block.subarray(at).every((byte) => byte === 0)) {
            break;
        }
        const identifier = view.getUint16(at + 4);
        const nameSize = (1 + block[at + 6] + 1) & ~1;
        const dataSize = view.getUint32(at + 6 + nameSize);
        const dataStart = at + 6 + nameSize + 4;
        if (dataStart + dataSize > block.length) {
            throw new FormatError('resource runs past the block');
        }
        resources.push({
            head: block.subarray(at, at + 6 + nameSize),
            identifier,
            data: block.subarray(dataStart, dataStart + dataSize),
        });
        at = dataStart + dataSize + (dataSize & 1);
    }
    return resources;
}

function serialisePhotoshopResources(resources) {
    const parts = [];
    for (const {head, data} of resources) {
        const size = new Uint8Array(4);
        new DataView(size.buffer).setUint32(0, data.length);
        parts.push(head, size, data);
        if (data.length & 1) {
            parts.push(Uint8Array.of(0));
        }
    }
    return concatenate(parts);
}

const isPhotoshopThumbnail = (resource) =>
    resource.identifier === PHOTOSHOP_THUMBNAIL || resource.identifier === PHOTOSHOP_THUMBNAIL_OLD;

// Photoshop splits a resource block that is too large for one segment across
// consecutive segments, so the segments are joined before parsing.
function joinPhotoshopBlock(segments) {
    return concatenate(segments.filter(
                                   (segment) => segmentKind(segment) === 'photoshop'
    ).map((segment) => segment.data.subarray(SIGNATURE.photoshop.length)));
}

function photoshopHasThumbnail(segments) {
    try {
        return parsePhotoshopResources(joinPhotoshopBlock(segments)).some(isPhotoshopThumbnail);
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        return false;
    }
}

// Build the data of a Photoshop thumbnail resource around a JPEG file. The
// header describes the uncompressed size of the thumbnail as 24 bit RGB rows
// padded to a multiple of four bytes.
function photoshopThumbnailData(thumbnail) {
    const header = new Uint8Array(PHOTOSHOP_THUMBNAIL_HEADER_SIZE);
    const view = new DataView(header.buffer);
    const rowBytes = Math.floor((thumbnail.width * 24 + 31) / 32) * 4;
    view.setUint32(0, 1);
    view.setUint32(4, thumbnail.width);
    view.setUint32(8, thumbnail.height);
    view.setUint32(12, rowBytes);
    view.setUint32(16, rowBytes * thumbnail.height);
    view.setUint32(20, thumbnail.bytes.length);
    view.setUint16(24, 24);
    view.setUint16(26, 1);
    return concatenate([header, thumbnail.bytes]);
}

// Redraw or remove the thumbnail in the Photoshop segments of a list. The
// result is the list with those segments rebuilt, or the same list when
// there was nothing to do. Anything that could not be done is added to
// warnings.
function editPhotoshopThumbnail(segments, job, warnings) {
    let resources;
    try {
        resources = parsePhotoshopResources(joinPhotoshopBlock(segments));
    } catch (error) {
        if (!isFormatProblem(error)) {
            throw error;
        }
        warnings.push(
            'The Photoshop block could not be read, so it was copied unchanged. ' +
            'A thumbnail in it would still show the whole frame.'
        );
        return segments;
    }
    if (!resources.some(isPhotoshopThumbnail)) {
        return segments;
    }

    let redrawn = false;
    const edited = [];
    for (const resource of resources) {
        if (!isPhotoshopThumbnail(resource)) {
            edited.push(resource);
            continue;
        }
        if (job.thumbnails !== 'redraw' || redrawn) {
            continue;
        }
        const old = findFrame(resource.data.subarray(PHOTOSHOP_THUMBNAIL_HEADER_SIZE));
        const side = old ? Math.max(old.width, old.height) : DEFAULT_THUMBNAIL_SIDE;
        const thumbnail = job.drawThumbnail(side, MAX_SEGMENT_DATA, true);
        if (thumbnail === null) {
            continue;
        }
        // The old format stored its channels in a different order, so a redrawn
        // thumbnail always takes the current identifier.
        const head = resource.head.slice();
        new DataView(head.buffer).setUint16(4, PHOTOSHOP_THUMBNAIL);
        edited.push(
            {head, identifier: PHOTOSHOP_THUMBNAIL, data: photoshopThumbnailData(thumbnail)}
        );
        redrawn = true;
    }
    if (!redrawn && job.thumbnails === 'redraw') {
        warnings.push('The Photoshop thumbnail was removed, because it could not be redrawn.');
    }

    const block = serialisePhotoshopResources(edited);
    const room = MAX_SEGMENT_DATA - SIGNATURE.photoshop.length;
    const rebuilt = [];
    for (let at = 0; at < block.length; at += room) {
        rebuilt.push({
            marker: MARKER_APP13,
            data: concatenate([SIGNATURE.photoshop, block.subarray(at, at + room)]),
        });
    }

    // Put the rebuilt segments where the first Photoshop segment was.
    const result = [];
    let placed = false;
    for (const segment of segments) {
        if (segmentKind(segment) !== 'photoshop') {
            result.push(segment);
        } else if (!placed) {
            result.push(...rebuilt);
            placed = true;
        }
    }
    return result;
}


// XMP thumbnails

// Illustrator, InDesign and old versions of Photoshop store a thumbnail in
// the XMP packet as base64 text inside an element with one of these names.
const XMP_THUMBNAIL_ELEMENTS = ['xmp:Thumbnails', 'xap:Thumbnails'];

// Find the byte range of a thumbnail element in an XMP segment, from the
// start of its opening tag to the end of its closing tag.
function findXmpThumbnails(data) {
    for (const element of XMP_THUMBNAIL_ELEMENTS) {
        const start = indexOfBytes(data, ascii(`<${element}`));
        if (start < 0) {
            continue;
        }
        const closing = ascii(`</${element}>`);
        const end = indexOfBytes(data, closing, start);
        if (end < 0) {
            continue;
        }
        return {start, end: end + closing.length};
    }
    return null;
}

// Cut the thumbnail element out of an XMP packet. The main packet has no
// checksum and nothing points into it by offset, so it stays valid with text
// removed. An extended XMP segment is covered by a digest held in the main
// packet, so it is left alone and a warning is added.
function stripXmpThumbnails(data, warnings) {
    if (!startsWith(data, SIGNATURE.xmp)) {
        if (findXmpThumbnails(data) !== null) {
            warnings.push(
                'Extended XMP holds a thumbnail that could not be removed. ' +
                'It still shows the whole frame.'
            );
        }
        return data;
    }
    let stripped = data;
    for (let range = findXmpThumbnails(stripped); range !== null;
         range = findXmpThumbnails(stripped)) {
        stripped = concatenate([stripped.subarray(0, range.start), stripped.subarray(range.end)]);
    }
    return stripped;
}


// Data after the image, and the MPF index that may point into it

// Read the entries of an MPF index. Each entry describes one image in the
// file, starting with the main one. The offset of every later image counts
// from the first byte of the TIFF header in the MPF segment.
function readMpfEntries(data) {
    const tiff = new Tiff(data, SIGNATURE.mpf.length);
    const index = tiff.directory(tiff.u32(4));
    const count = tiff.number(index, TAG.mpfImageCount);
    const list = index.entries.find((entry) => entry.tag === TAG.mpfEntries);
    if (count === null || !list || list.count < count * 16) {
        throw new FormatError('no MPF entry list');
    }
    const at = tiff.u32(list.field);
    const entries = [];
    for (let i = 0; i < count; i++) {
        entries.push({
            sizeField: at + i * 16 + 4,
            offsetField: at + i * 16 + 8,
            size: tiff.u32(at + i * 16 + 4),
            offset: tiff.u32(at + i * 16 + 8),
        });
    }
    return entries;
}

// Rewrite the offsets of an MPF index for a file whose main image changed
// length. The images after the main one keep their distance from its end.
function moveMpfOffsets(data, layout) {
    const moved = data.slice();
    const tiff = new Tiff(moved, SIGNATURE.mpf.length);
    const entries = readMpfEntries(moved);
    tiff.setU32(entries[0].sizeField, layout.newPictureEnd);
    for (const entry of entries.slice(1)) {
        const oldPosition = layout.oldBase + entry.offset;
        if (entry.offset === 0 || oldPosition < layout.oldPictureEnd) {
            continue;
        }
        const newPosition = layout.newPictureEnd + (oldPosition - layout.oldPictureEnd);
        tiff.setU32(entry.offsetField, newPosition - layout.newBase);
    }
    return moved;
}

// Find where the TIFF header of the MPF segment sits in a file.
function findMpfBase(fileBytes) {
    for (const segment of headerSegments(fileBytes)) {
        if (segment.marker === MARKER_APP2 &&
            startsWith(fileBytes, SIGNATURE.mpf, segment.dataStart)) {
            return segment.dataStart + SIGNATURE.mpf.length;
        }
    }
    return -1;
}


// Assembly

// Build the output file of a crop.
//
// job.stream            the cropped image from libjpeg-turbo, without
//                       application or comment segments
// job.segments          the segments of the source file, in file order
// job.sourceBytes       the source file
// job.sourcePictureEnd  the offset just past its end of image marker
// job.width, job.height the size of the cropped image as stored
// job.dropKinds         the segment kinds left out by the user
// job.thumbnails        'redraw', 'remove' or 'keep'
// job.trailing          'drop' or 'keep'
// job.drawThumbnail     a function that takes the longest side, the largest
//                       size in bytes and whether to write a JFIF header, and
//                       returns the cropped image as a small JPEG with its
//                       width and height, or null when it cannot be made to
//                       fit
//
// The result is the file, with a list of warnings about anything in the
// source file that could not be brought in line with the crop.
export function buildOutput(job) {
    const warnings = [];
    const orientation = readOrientation(job.segments);
    const trailing = job.sourceBytes.subarray(job.sourcePictureEnd);
    const keepTrailing = job.trailing === 'keep' && trailing.length > 0;
    const editThumbnails = job.thumbnails !== 'keep';

    let segments = job.segments;
    if (editThumbnails && !job.dropKinds.includes('photoshop')) {
        segments = editPhotoshopThumbnail(segments, job, warnings);
    }

    const output = [];
    let orientationRestored = false;

    for (const segment of segments) {
        const kind = segmentKind(segment);
        const optional = OPTIONAL_KINDS.find((candidate) => candidate.kind === kind);

        if (optional && job.dropKinds.includes(kind)) {
            // A dropped Exif block is replaced by one that holds only the
            // orientation, so that viewers still turn the image the right way.
            if (kind === 'exif' && orientation !== 1 && !orientationRestored) {
                output.push({marker: MARKER_APP1, data: orientationOnlyExif(orientation)});
                orientationRestored = true;
            }
            continue;
        }

        let data = segment.data;
        if (kind === 'exif') {
            data = editExif(data, job, warnings);
        } else if (kind === 'jfif' && editThumbnails && jfifThumbnailSize(data) > 0) {
            data = stripJfifThumbnail(data);
        } else if (kind === 'jfxx' && editThumbnails) {
            data = job.thumbnails === 'redraw' ? redrawJfxx(job) : null;
            if (data === null) {
                if (job.thumbnails === 'redraw') {
                    warnings.push(
                        'The JFXX thumbnail was removed, because it could not be redrawn.'
                    );
                }
                continue;
            }
        } else if (kind === 'xmp' && editThumbnails) {
            data = stripXmpThumbnails(data, warnings);
        } else if (kind === 'mpf' && !keepTrailing) {
            // The index lists images that are not in the output.
            continue;
        }
        output.push({marker: segment.marker, data});
    }

    const headerSize = output.reduce((sum, segment) => sum + 4 + segment.data.length, 0);
    const newPictureEnd = 2 + headerSize + job.stream.length - 2;

    if (keepTrailing) {
        const mpf = output.find((segment) => segmentKind(segment) === 'mpf');
        const oldBase = findMpfBase(job.sourceBytes);
        if (mpf && oldBase >= 0) {
            let newBase = 2;
            for (const segment of output) {
                if (segment === mpf) {
                    break;
                }
                newBase += 4 + segment.data.length;
            }
            newBase += 4 + SIGNATURE.mpf.length;
            try {
                mpf.data = moveMpfOffsets(mpf.data, {
                    oldBase,
                    newBase,
                    oldPictureEnd: job.sourcePictureEnd,
                    newPictureEnd,
                });
            } catch (error) {
                if (!isFormatProblem(error)) {
                    throw error;
                }
                warnings.push(
                    'The MPF index could not be read, so the offsets in it were not updated ' +
                    'and the images after the main one may not be found.'
                );
            }
        }
    }

    const parts = [Uint8Array.of(0xff, MARKER_SOI)];
    for (const segment of output) {
        if (segment.data.length > MAX_SEGMENT_DATA) {
            throw new Error('A segment grew past its size limit');
        }
        const length = segment.data.length + 2;
        parts.push(Uint8Array.of(0xff, segment.marker, length >> 8, length & 0xff), segment.data);
    }
    parts.push(job.stream.subarray(2));
    if (keepTrailing) {
        parts.push(trailing);
    }

    return {bytes: concatenate(parts), warnings};
}

// Make the drawThumbnail function for buildOutput out of a way to render the
// cropped image and a way to encode pixels.
//
// The first argument is a function that takes the longest side wanted and
// returns pixels with their width and height. The second is a function that
// takes pixels, width, height, a quality setting and whether to write a JFIF
// header, and returns a JPEG file.
export function thumbnailDrawer(render, encode) {
    const rendered = new Map();
    return (side, room, withJfifHeader) => {
        // Halve the size until some quality setting fits, and give up below 16
        // pixels, where a thumbnail stops being useful.
        for (let size = Math.max(side, 16); size >= 16; size = Math.floor(size / 2)) {
            if (!rendered.has(size)) {
                rendered.set(size, render(size));
            }
            const picture = rendered.get(size);
            for (const quality of THUMBNAIL_QUALITIES) {
                const bytes =
                    encode(picture.pixels, picture.width, picture.height, quality, withJfifHeader);
                if (bytes.length <= room) {
                    return {bytes, width: picture.width, height: picture.height};
                }
            }
        }
        return null;
    };
}
