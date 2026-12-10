// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file handles crop presets. A preset is a rectangle saved under a name,
// together with the size of the image on which it was made. All of its numbers
// are pixels of the image as it is displayed, so a preset means the same for
// two files that show alike and store their rows in a different order.
//
//   { name, width, height, left, top, right, bottom }
//
// A preset is offered for every image of about the same proportions as
// its own. On an image of its own size it gives its rectangle exactly, and
// on another size the rectangle is scaled along.
//
// The address of the page can hold a rectangle in the same terms, after the
// number sign. That makes a link which applies the rectangle to whatever is
// opened from it. The size of the image is optional there, and a rectangle
// without one is taken as plain pixels.
//
//   #crop=left,top,width,height&of=widthxheight

// Two images count as the same shape when their ratios of width to height
// differ by no more than this fraction. That covers sizes which round one
// ratio differently, such as 1366 by 768 and 1920 by 1080, and keeps the
// common ratios apart, of which 4 to 3 and 3 to 2 lie closest together.
export const SHAPE_TOLERANCE = 0.01;

export function sameShape(a, b) {
    const ratio = (a.width / a.height) / (b.width / b.height);
    return Math.abs(Math.log(ratio)) <= Math.log(1 + SHAPE_TOLERANCE);
}

const sameSize = (a, b) => a.width === b.width && a.height === b.height;

// This function says whether a rectangle can be used on an image of the given
// size. A rectangle with a known image size goes by shape, and one without has
// to fit inside the image as it is.
export function suits(preset, picture) {
    if (preset.width === null) {
        return preset.right <= picture.width && preset.bottom <= picture.height;
    }
    return sameShape(preset, picture);
}

// This function gives the presets that suit an image, with those made for its
// exact size first and each group in the order of the names.
export function presetsFor(presets, picture) {
    return presets.filter((preset) => suits(preset, picture))
        .sort(
            (a, b) => Number(sameSize(b, picture)) - Number(sameSize(a, picture)) ||
                a.name.localeCompare(b.name, undefined, {numeric: true})
        );
}

// This function says whether a preset has to be scaled to be used on an
// image.
export const isScaledFor = (preset, picture) => preset.width !== null && !sameSize(preset, picture);

// This function gives the rectangle of a preset on an image of the given
// size, in whole pixels and inside the image. The caller still has to move it
// onto the block grid of the file.
export function placeOn(preset, picture) {
    const across = isScaledFor(preset, picture) ? picture.width / preset.width : 1;
    const down = isScaledFor(preset, picture) ? picture.height / preset.height : 1;
    const within = (value, most) => Math.min(Math.max(Math.round(value), 0), most);
    const left = within(preset.left * across, picture.width - 1);
    const top = within(preset.top * down, picture.height - 1);
    return {
        left,
        top,
        right: Math.max(within(preset.right * across, picture.width), left + 1),
        bottom: Math.max(within(preset.bottom * down, picture.height), top + 1),
    };
}

// Add a preset to a list. It takes the place of one with the same name for
// the same shape of image, so saving under a name twice updates it.
export function withPreset(presets, preset) {
    return [...presets.filter((other) => !isSamePreset(other, preset)), preset];
}

export const isSamePreset = (a, b) => a.name === b.name && sameShape(a, b);

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// This function says whether an object has the numbers of a rectangle inside
// an image. The size of the image may be missing, as null in both fields.
function isSound(preset) {
    const {width, height, left, top, right, bottom} = preset;
    if (![left, top, right, bottom].every(isCount) || right <= left || bottom <= top) {
        return false;
    }
    if (width === null && height === null) {
        return true;
    }
    return isCount(width) && isCount(height) && right <= width && bottom <= height;
}

// Read a list written by serialize. Storage can hold anything, since the user
// or another version of the page may have written it, so whatever does not
// look like a preset is left out.
export function parse(text) {
    let list;
    try {
        list = JSON.parse(text ?? '[]');
    } catch {
        return [];
    }
    if (!Array.isArray(list)) {
        return [];
    }
    return list.filter((entry) => entry !== null && typeof entry === 'object')
        .map(
            ({name, width, height, left, top, right, bottom}) =>
                ({name, width, height, left, top, right, bottom})
        )
        .filter(
            (preset) => typeof preset.name === 'string' && preset.name !== '' &&
                preset.width !== null && isSound(preset)
        );
}

export const serialize = (presets) => JSON.stringify(presets);

// Write a rectangle as the part of an address that follows the number sign.
export function toFragment(preset) {
    const {left, top, right, bottom, width, height} = preset;
    const crop = `crop=${left},${top},${right - left},${bottom - top}`;
    return width === null ? crop : `${crop}&of=${width}x${height}`;
}

// Read a rectangle from the part of an address that follows the number sign.
// The result is null when there is none or when it makes no sense.
export function fromFragment(fragment) {
    const fields = new URLSearchParams(fragment.replace(/^#/, ''));
    const crop = /^(\d{1,9}),(\d{1,9}),(\d{1,9}),(\d{1,9})$/.exec(fields.get('crop') ?? '');
    const of = /^(\d{1,9})x(\d{1,9})$/.exec(fields.get('of') ?? '');
    if (!crop || (fields.has('of') && !of)) {
        return null;
    }
    const [left, top, width, height] = crop.slice(1).map(Number);
    const preset = {
        name: '',
        width: of ? Number(of[1]) : null,
        height: of ? Number(of[2]) : null,
        left,
        top,
        right: left + width,
        bottom: top + height,
    };
    return isSound(preset) ? preset : null;
}
