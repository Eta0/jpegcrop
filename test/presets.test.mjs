// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file tests the crop presets. Run it with node.

import assert from 'node:assert/strict';

import * as presets from '../site/presets.js';

const size = (width, height) => ({width, height});
const preset = (name, width, height, left, top, right, bottom) =>
    ({name, width, height, left, top, right, bottom});

// Sizes that round one ratio differently are one shape, and the common
// ratios stay apart.
assert.ok(presets.sameShape(size(1920, 1080), size(1366, 768)));
assert.ok(presets.sameShape(size(4032, 3024), size(4000, 3000)));
assert.ok(presets.sameShape(size(4032, 3024), size(4080, 3072)));
assert.ok(presets.sameShape(size(3000, 2000), size(6000, 4000)));
assert.ok(!presets.sameShape(size(4000, 3000), size(3000, 2000)));
assert.ok(!presets.sameShape(size(4000, 3000), size(3000, 4000)));
assert.ok(!presets.sameShape(size(1920, 1080), size(1920, 1200)));
assert.ok(!presets.sameShape(size(5, 4), size(4, 3)));
assert.ok(presets.sameShape(size(1000, 1000), size(1010, 1000)));
assert.ok(!presets.sameShape(size(1000, 1000), size(1011, 1000)));
// The comparison is symmetric, so the order of the two images does not matter.
assert.ok(presets.sameShape(size(1000, 1010), size(1000, 1000)));
assert.ok(!presets.sameShape(size(1000, 1011), size(1000, 1000)));

const banner = preset('Banner', 4000, 3000, 160, 96, 3840, 1296);
const face = preset('Face', 4000, 3000, 1500, 500, 2500, 1500);
const other = preset('Banner', 3000, 2000, 0, 0, 3000, 1000);
const scaled = preset('Avatar', 2000, 1500, 100, 100, 600, 600);
const list = [scaled, other, face, banner];

// An image gets the presets of its shape, with those of its size first.
assert.deepEqual(
    presets.presetsFor(list, size(4000, 3000)).map((entry) => entry.name),
    ['Banner', 'Face', 'Avatar']
);
assert.deepEqual(
    presets.presetsFor(list, size(2000, 1500)).map((entry) => entry.name),
    ['Avatar', 'Banner', 'Face']
);
assert.deepEqual(presets.presetsFor(list, size(6000, 4000)), [other]);
assert.deepEqual(presets.presetsFor(list, size(3000, 4000)), []);
// Names with numbers sort by the numbers.
assert.deepEqual(
    presets
        .presetsFor(
            [preset('Page 10', 8, 8, 0, 0, 1, 1), preset('Page 9', 8, 8, 0, 0, 1, 1)],
            size(8, 8)
        )
        .map((entry) => entry.name),
    ['Page 9', 'Page 10']
);

// On its own size a preset gives its rectangle as it is.
assert.deepEqual(
    presets.placeOn(banner, size(4000, 3000)),
    {left: 160, top: 96, right: 3840, bottom: 1296}
);
assert.ok(!presets.isScaledFor(banner, size(4000, 3000)));
// On another size it is scaled, each axis by the ratio of the two sizes along
// that axis.
assert.ok(presets.isScaledFor(banner, size(2000, 1500)));
assert.deepEqual(
    presets.placeOn(banner, size(2000, 1500)),
    {left: 80, top: 48, right: 1920, bottom: 648}
);
assert.deepEqual(
    presets.placeOn(banner, size(4032, 3024)),
    {left: 161, top: 97, right: 3871, bottom: 1306}
);
// A rectangle that covers its image covers the other image too.
assert.deepEqual(
    presets.placeOn(preset('All', 4000, 3000, 0, 0, 4000, 3000), size(1366, 1025)),
    {left: 0, top: 0, right: 1366, bottom: 1025}
);
// A rectangle never comes out empty, however small the image.
assert.deepEqual(
    presets.placeOn(preset('Dot', 4000, 3000, 3999, 2999, 4000, 3000), size(4, 3)),
    {left: 3, top: 2, right: 4, bottom: 3}
);
assert.deepEqual(
    presets.placeOn(preset('Sliver', 4000, 3000, 10, 10, 11, 11), size(40, 30)),
    {left: 0, top: 0, right: 1, bottom: 1}
);

// Saving under a name that is in use for the shape replaces that preset,
// and leaves a preset of that name for another shape alone.
{
    const moved = preset('Banner', 4032, 3024, 0, 0, 100, 100);
    const after = presets.withPreset(list, moved);
    assert.equal(after.length, list.length);
    assert.ok(after.includes(moved) && after.includes(other) && !after.includes(banner));
    assert.equal(
        presets.withPreset(list, preset('New', 4000, 3000, 0, 0, 1, 1)).length,
        list.length + 1
    );
}

// What is written to storage reads back the same, and anything else in
// storage is left out without a failure.
assert.deepEqual(presets.parse(presets.serialize(list)), list);
assert.deepEqual(presets.parse(null), []);
assert.deepEqual(presets.parse(''), []);
assert.deepEqual(presets.parse('{"name":"x"}'), []);
assert.deepEqual(presets.parse('not json'), []);
assert.deepEqual(
    presets.parse(JSON.stringify([
        null,
        7,
        'text',
        [],
        {name: 'no numbers'},
        {...banner, name: ''},
        {...banner, name: 5},
        {...banner, left: -1},
        {...banner, left: 1.5},
        {...banner, right: 160},
        {...banner, right: 4001},
        {...banner, bottom: 3001},
        {...banner, width: null, height: null},
        {...banner, width: '4000'},
        {...banner, extra: 'dropped'},
    ])),
    [banner]
);

// The next checks are about a rectangle in the address of the page.
assert.equal(presets.toFragment(banner), 'crop=160,96,3680,1200&of=4000x3000');
assert.deepEqual(
    presets.fromFragment('#crop=160,96,3680,1200&of=4000x3000'),
    {...banner, name: ''}
);
assert.deepEqual(presets.fromFragment(`#${presets.toFragment(face)}`), {...face, name: ''});
{
    const plain = presets.fromFragment('#crop=32,64,640,480');
    assert.deepEqual(
        plain,
        {name: '', width: null, height: null, left: 32, top: 64, right: 672, bottom: 544}
    );
    assert.equal(presets.toFragment(plain), 'crop=32,64,640,480');
    // A crop without a size of its own suits every image large enough to
    // contain it.
    assert.ok(presets.suits(plain, size(672, 544)));
    assert.ok(presets.suits(plain, size(4000, 3000)));
    assert.ok(!presets.suits(plain, size(671, 544)));
    assert.ok(!presets.suits(plain, size(672, 543)));
    assert.ok(!presets.isScaledFor(plain, size(4000, 3000)));
    assert.deepEqual(
        presets.placeOn(plain, size(4000, 3000)),
        {left: 32, top: 64, right: 672, bottom: 544}
    );
}
// Other fields in the address are left alone, and their order is free.
assert.deepEqual(
    presets.fromFragment('#x=1&of=4000x3000&crop=160,96,3680,1200'),
    {...banner, name: ''}
);
for (const nonsense
         of ['',
             '#',
             '#crop',
             '#crop=',
             '#crop=1,2,3',
             '#crop=1,2,3,4,5',
             '#crop=a,b,c,d',
             '#crop=-1,0,5,5',
             '#crop=0,0,0,5',
             '#crop=0,0,5,0',
             '#crop=1.5,0,5,5',
             '#crop=0,0,5,5&of=',
             '#crop=0,0,5,5&of=4x',
             '#crop=0,0,5,5&of=4x4',
             '#crop=0,0,5,5&of=0x0',
             '#crop=0,0,99999999999,5',
             '#of=4000x3000',
]) {
    assert.equal(presets.fromFragment(nonsense), null, nonsense);
}

console.log('crop presets hold');
