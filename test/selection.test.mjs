// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file checks the geometry of the crop rectangle with random cases. Run
// it with node.

import assert from 'node:assert/strict';

import * as selection from '../site/selection.js';

// This is a small deterministic generator, so that a failure can be
// reproduced.
let seed = 12345;
function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
}
const pick = (items) => items[Math.floor(random() * items.length)];
const between = (low, high) => low + random() * (high - low);

function randomBounds() {
    return {
        width: Math.floor(between(1, pick([40, 300, 5000]))),
        height: Math.floor(between(1, pick([40, 300, 5000]))),
        gridX: pick([8, 16, 32]),
        gridY: pick([8, 16, 32]),
        wholeBlocks: random() < 0.3,
        ratio: random() < 0.5 ? null : pick([1, 4 / 3, 3 / 2, 16 / 9, 9 / 16, 0.01, 100]),
    };
}

function assertShape(rect, bounds, context) {
    if (bounds.ratio === null || bounds.wholeBlocks) {
        return;
    }
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    // One side is the other scaled and rounded, unless it was held at a
    // single pixel.
    const widthFits = Math.abs(width - height * bounds.ratio) <= 0.5 + 1e-9 || width === 1;
    const heightFits = Math.abs(height - width / bounds.ratio) <= 0.5 + 1e-9 || height === 1;
    assert.ok(
        widthFits || heightFits,
        `${context} gave ${width} × ${height} for ratio ${bounds.ratio}`
    );
}

for (let round = 0; round < 20000; round++) {
    const bounds = randomBounds();
    const loose = () => ({
        left: between(-50, bounds.width + 50),
        top: between(-50, bounds.height + 50),
        right: between(-50, bounds.width + 50),
        bottom: between(-50, bounds.height + 50),
    });

    let rect = selection.conform(loose(), bounds);
    assert.ok(selection.isValid(rect, bounds), `conform gave ${JSON.stringify({rect, bounds})}`);
    assertShape(rect, bounds, 'conform');
    assert.deepEqual(selection.conform(rect, bounds), rect, 'conform is stable on its own output');

    const whole = selection.wholePicture({...bounds, ratio: null});
    assert.deepEqual(whole, {left: 0, top: 0, right: bounds.width, bottom: bounds.height});

    for (let step = 0; step < 8; step++) {
        const before = rect;
        const action = pick(['move', 'corner', 'edgeX', 'edgeY', 'largest']);
        if (action === 'move') {
            rect = selection.move(rect, between(-200, 200), between(-200, 200), bounds);
            if (!bounds.wholeBlocks) {
                assert.equal(
                    rect.right - rect.left,
                    before.right - before.left,
                    'move keeps the width'
                );
                assert.equal(
                    rect.bottom - rect.top,
                    before.bottom - before.top,
                    'move keeps the height'
                );
            }
        } else if (action === 'largest') {
            rect = selection.largestWithRatio(rect, bounds);
        } else {
            const anchor = {x: pick([rect.left, rect.right]), y: pick([rect.top, rect.bottom])};
            const pointer = {
                x: between(-50, bounds.width + 50),
                y: between(-50, bounds.height + 50)
            };
            const fromCentre = random() < 0.3;
            rect = selection.drag(
                rect,
                anchor,
                pointer,
                action !== 'edgeY',
                action !== 'edgeX',
                bounds,
                fromCentre
            );
        }
        assert.ok(
            selection.isValid(rect, bounds),
            `${action} gave ${JSON.stringify({before, rect, bounds})}`
        );
        assertShape(rect, bounds, action);
    }
}

// A typed size is met exactly whenever it fits in the image.
for (let round = 0; round < 20000; round++) {
    const bounds = randomBounds();
    const rect = selection.conform(
        {
            left: between(0, bounds.width),
            top: between(0, bounds.height),
            right: between(0, bounds.width),
            bottom: between(0, bounds.height),
        },
        bounds
    );
    const width = random() < 0.7 ? Math.floor(between(1, bounds.width * 1.2)) : null;
    const height = random() < 0.7 ? Math.floor(between(1, bounds.height * 1.2)) : null;
    const sized = selection.resize(rect, width, height, bounds);
    assert.ok(
        selection.isValid(sized, bounds),
        `resize gave ${JSON.stringify({rect, width, height, sized, bounds})}`
    );
    assertShape(sized, bounds, 'resize');
    if (bounds.ratio === null && !bounds.wholeBlocks) {
        if (width !== null) {
            assert.equal(sized.right - sized.left, Math.min(width, bounds.width));
        }
        if (height !== null) {
            assert.equal(sized.bottom - sized.top, Math.min(height, bounds.height));
        }
    }
}
{
    const bounds =
        {width: 4032, height: 3024, gridX: 16, gridY: 16, wholeBlocks: false, ratio: 16 / 9};
    const sized =
        selection.resize({left: 528, top: 2512, right: 1259, bottom: 2923}, 1920, null, bounds);
    assert.deepEqual(sized, {left: 528, top: 1936, right: 2448, bottom: 3016});
}

// Turning a rectangle swaps its sides when the image has room for that.
for (let round = 0; round < 20000; round++) {
    const ratio = pick([4 / 3, 3 / 2, 16 / 9, 5 / 4, 2]);
    const bounds = {...randomBounds(), ratio, wholeBlocks: false};
    const rect = selection.conform(
        {
            left: between(0, bounds.width),
            top: between(0, bounds.height),
            right: between(0, bounds.width),
            bottom: between(0, bounds.height),
        },
        bounds
    );
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    // A rectangle pressed against the edge of a small image may not have
    // reached the shape, and then turning it has no exact answer.
    if (Math.abs(width - height * ratio) > 0.5 && Math.abs(height - width / ratio) > 0.5) {
        continue;
    }

    const turnedBounds = {...bounds, ratio: 1 / ratio};
    const turned = selection.turned(rect, turnedBounds);
    assert.ok(
        selection.isValid(turned, turnedBounds),
        `turned gave ${JSON.stringify({rect, turned, bounds})}`
    );
    assertShape(turned, turnedBounds, 'turned');
    if (height <= bounds.width && width <= bounds.height) {
        assert.equal(
            turned.right - turned.left,
            height,
            'a turned rectangle takes the old height as its width'
        );
        assert.equal(
            turned.bottom - turned.top,
            width,
            'a turned rectangle takes the old width as its height'
        );
    }
}

// A drag without a fixed shape puts the free corner exactly on the pointer.
{
    const bounds =
        {width: 1000, height: 800, gridX: 16, gridY: 16, wholeBlocks: false, ratio: null};
    const rect = selection.drag(
        {left: 32, top: 48, right: 400, bottom: 300},
        {x: 32, y: 48},
        {x: 517.4, y: 233.6},
        true,
        true,
        bounds
    );
    assert.deepEqual(rect, {left: 32, top: 48, right: 517, bottom: 234});
    const flipped = selection.drag(rect, {x: 517, y: 234}, {x: 100, y: 100}, true, true, bounds);
    assert.deepEqual(flipped, {left: 96, top: 96, right: 517, bottom: 234});
}

// A drag from the centre grows the rectangle the same way on both sides.
{
    const bounds =
        {width: 1000, height: 800, gridX: 16, gridY: 16, wholeBlocks: false, ratio: null};
    const rect = selection.drag(
        {left: 320, top: 320, right: 480, bottom: 480},
        {x: 400, y: 400},
        {x: 496, y: 464},
        true,
        true,
        bounds,
        true
    );
    assert.deepEqual(rect, {left: 304, top: 336, right: 496, bottom: 464});
}

// Orientation transforms invert, keep rectangles inside the frame, and
// agree with their own account of which edge goes where.
for (let orientation = 1; orientation <= 8; orientation++) {
    const width = 640;
    const height = 480;
    const transform = selection.orientationTransform(orientation, width, height);
    assert.equal(transform.displayWidth, orientation >= 5 ? height : width);
    for (let i = 0; i < 100; i++) {
        const x = between(0, width);
        const y = between(0, height);
        const shown = transform.toDisplay(x, y);
        assert.ok(
            shown.x >= 0 && shown.x <= transform.displayWidth && shown.y >= 0 &&
            shown.y <= transform.displayHeight
        );
        const back = transform.toStored(shown.x, shown.y);
        assert.ok(Math.abs(back.x - x) < 1e-9 && Math.abs(back.y - y) < 1e-9);
    }
    const rect = {left: 16, top: 32, right: 300, bottom: 200};
    const shown = transform.rectToDisplay(rect);
    assert.deepEqual(transform.rectToStored(shown), rect);

    // Nudging the stored left edge must move its displayed edge, as reported
    // by displayEdges, and no other.
    const edges = transform.displayEdges();
    const nudged = transform.rectToDisplay({...rect, left: rect.left + 16});
    const changed = Object.keys(shown).filter((edge) => shown[edge] !== nudged[edge]);
    assert.deepEqual(changed, [edges.left], `orientation ${orientation}`);
    const nudgedTop = transform.rectToDisplay({...rect, top: rect.top + 16});
    assert.deepEqual(
        Object.keys(shown).filter((edge) => shown[edge] !== nudgedTop[edge]),
        [edges.top]
    );
}

console.log('selection geometry holds');
