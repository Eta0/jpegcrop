// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file holds the geometry of the crop rectangle.
//
// A lossless crop can only begin on a block boundary. JPEG codes an image in
// units of 8 × 8 pixels or a small multiple of that, and the unit that holds
// the top left pixel of the crop has to be copied whole. The far edges are
// free, because a JPEG file states its size in pixels and a decoder hides
// whatever the last units hold beyond that size.
//
// A rectangle here is { left, top, right, bottom } in whole pixels of the
// image as it is stored in the file, with right and bottom exclusive. A bounds
// object holds the rules for the rectangle.
//
//   width, height   size of the stored image
//   gridX, gridY    size of the coding unit, which left and top must be a
//                   multiple of
//   wholeBlocks     when true, right and bottom must also lie on the grid or
//                   on the edge of the image
//   ratio           width divided by height to hold, or null for any shape
//
// A viewer may show the image turned or mirrored, following the Exif
// orientation tag. This file has two coordinate frames. The stored frame is
// the image as kept in the file, and the displayed frame is the image as shown
// by a viewer. Rectangles are kept in the stored frame, and the transforms
// below go between the two.

// This is how each Exif orientation value maps a stored point to a displayed
// one. Row n holds a, b, c and d of the matrix for value n, where display x
// is a * x + c * y and display y is b * x + d * y, before the shift that
// brings the result back to positive coordinates.
const ORIENTATION_MATRICES = [
    null,
    [1, 0, 0, 1],
    [-1, 0, 0, 1],
    [-1, 0, 0, -1],
    [1, 0, 0, -1],
    [0, 1, 1, 0],
    [0, 1, -1, 0],
    [0, -1, -1, 0],
    [0, -1, 1, 0],
];

// Build the transform between the stored frame and the displayed frame for an
// image of the given stored size.
export function orientationTransform(orientation, width, height) {
    const [a, b, c, d] = ORIENTATION_MATRICES[orientation] ?? ORIENTATION_MATRICES[1];
    const swapsAxes = a === 0;
    const displayWidth = swapsAxes ? height : width;
    const displayHeight = swapsAxes ? width : height;
    // A negative coefficient flips an axis, which is undone by shifting the
    // result by the displayed extent of that axis.
    const shiftX = a < 0 || c < 0 ? displayWidth : 0;
    const shiftY = b < 0 || d < 0 ? displayHeight : 0;

    return {
        a,
        b,
        c,
        d,
        shiftX,
        shiftY,
        swapsAxes,
        displayWidth,
        displayHeight,

        toDisplay(x, y) {
            return {x: a * x + c * y + shiftX, y: b * x + d * y + shiftY};
        },

        // The matrix is orthogonal, so its inverse is its transpose.
        toStored(x, y) {
            const dx = x - shiftX;
            const dy = y - shiftY;
            return {x: a * dx + b * dy, y: c * dx + d * dy};
        },

        // Turn a displayed offset into a stored offset.
        vectorToStored(dx, dy) {
            return {x: a * dx + b * dy, y: c * dx + d * dy};
        },

        rectToDisplay(rect) {
            const p = this.toDisplay(rect.left, rect.top);
            const q = this.toDisplay(rect.right, rect.bottom);
            return {
                left: Math.min(p.x, q.x),
                top: Math.min(p.y, q.y),
                right: Math.max(p.x, q.x),
                bottom: Math.max(p.y, q.y),
            };
        },

        rectToStored(rect) {
            const p = this.toStored(rect.left, rect.top);
            const q = this.toStored(rect.right, rect.bottom);
            return {
                left: Math.min(p.x, q.x),
                top: Math.min(p.y, q.y),
                right: Math.max(p.x, q.x),
                bottom: Math.max(p.y, q.y),
            };
        },

        // This maps each stored edge to its displayed edge.
        displayEdges() {
            const storedLeft = a !== 0 ? (a > 0 ? 'left' : 'right') : (b > 0 ? 'top' : 'bottom');
            const storedTop = d !== 0 ? (d > 0 ? 'top' : 'bottom') : (c > 0 ? 'left' : 'right');
            const opposite = {left: 'right', right: 'left', top: 'bottom', bottom: 'top'};
            return {
                left: storedLeft,
                top: storedTop,
                right: opposite[storedLeft],
                bottom: opposite[storedTop],
            };
        },
    };
}

// This function gives the step size in pixels for each displayed edge of the
// selection. An edge that is free to sit on any pixel has a step of 1.
export function displayEdgeSteps(transform, bounds) {
    const edges = transform.displayEdges();
    const steps = {};
    steps[edges.left] = bounds.gridX;
    steps[edges.top] = bounds.gridY;
    steps[edges.right] = bounds.wholeBlocks ? bounds.gridX : 1;
    steps[edges.bottom] = bounds.wholeBlocks ? bounds.gridY : 1;
    return steps;
}

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

// This function gives the largest grid line that still leaves at least one
// pixel before the end.
const lastGridLine = (extent, grid) => Math.floor((extent - 1) / grid) * grid;

// Place a near edge, which is a left or a top, on the closest grid line.
function snapNear(value, grid, extent) {
    return clamp(Math.round(value / grid) * grid, 0, lastGridLine(extent, grid));
}

// Place a far edge, which is a right or a bottom, past its near edge. A far
// edge that must lie on the grid may also sit on the end of the image,
// because the last unit there is cut short in the source file too.
function snapFar(value, near, grid, extent, wholeBlocks) {
    if (!wholeBlocks) {
        return clamp(Math.round(value), near + 1, extent);
    }
    const line = Math.round(value / grid) * grid;
    const candidate = Math.abs(extent - value) <= Math.abs(line - value) ? extent : line;
    return candidate > near ? Math.min(candidate, extent) : Math.min(near + grid, extent);
}

// Shrink one far edge until the rectangle has the wanted shape. Only a far
// edge moves, so the rectangle stays inside the image and its near edges
// stay on the grid.
//
// A rectangle already counts as having the shape when one side is within
// half a step of where the other side puts it. That makes the result stable
// when the function is applied to its own output. With far edges held to the
// grid a step is a grid unit, so the shape is only as close as the grid
// allows.
function holdRatio(rect, bounds) {
    if (bounds.ratio === null) {
        return rect;
    }
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    const idealWidth = height * bounds.ratio;
    const idealHeight = width / bounds.ratio;
    const slackX = bounds.wholeBlocks ? bounds.gridX / 2 : 0.5;
    const slackY = bounds.wholeBlocks ? bounds.gridY / 2 : 0.5;
    if (Math.abs(width - idealWidth) <= slackX || Math.abs(height - idealHeight) <= slackY) {
        return rect;
    }

    let {right, bottom} = rect;
    if (width > idealWidth) {
        right = snapFar(
            rect.left + idealWidth,
            rect.left,
            bounds.gridX,
            bounds.width,
            bounds.wholeBlocks
        );
    } else {
        bottom = snapFar(
            rect.top + idealHeight,
            rect.top,
            bounds.gridY,
            bounds.height,
            bounds.wholeBlocks
        );
    }
    return {left: rect.left, top: rect.top, right, bottom};
}

// Turn any rectangle, with edges in any order and at any fraction of a pixel,
// into the closest one that follows the rules.
export function conform(rect, bounds) {
    const left = snapNear(Math.min(rect.left, rect.right), bounds.gridX, bounds.width);
    const top = snapNear(Math.min(rect.top, rect.bottom), bounds.gridY, bounds.height);
    const right = snapFar(
        Math.max(rect.left, rect.right),
        left,
        bounds.gridX,
        bounds.width,
        bounds.wholeBlocks
    );
    const bottom = snapFar(
        Math.max(rect.top, rect.bottom),
        top,
        bounds.gridY,
        bounds.height,
        bounds.wholeBlocks
    );
    return holdRatio({left, top, right, bottom}, bounds);
}

export function wholePicture(bounds) {
    return conform({left: 0, top: 0, right: bounds.width, bottom: bounds.height}, bounds);
}

// This function gives the largest rectangle of the wanted shape that shares
// its centre with the given one, as far as the grid allows.
export function largestWithRatio(rect, bounds) {
    if (bounds.ratio === null) {
        return conform(rect, bounds);
    }
    const centreX = (rect.left + rect.right) / 2;
    const centreY = (rect.top + rect.bottom) / 2;
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if (width > height * bounds.ratio) {
        width = height * bounds.ratio;
    } else {
        height = width / bounds.ratio;
    }
    return conform(
        {
            left: centreX - width / 2,
            top: centreY - height / 2,
            right: centreX + width / 2,
            bottom: centreY + height / 2,
        },
        bounds
    );
}

// Turn a rectangle on its side about its centre, so that its width becomes
// its height. The bounds must already hold the turned ratio. The rectangle
// keeps its size when the image has room for it turned, and is scaled down
// to fit when the image has not.
export function turned(rect, bounds) {
    const wantedWidth = rect.bottom - rect.top;
    const wantedHeight = rect.right - rect.left;
    const scale = Math.min(1, bounds.width / wantedWidth, bounds.height / wantedHeight);

    const place = (centre, size, grid, extent) => {
        const span = clamp(Math.round(size * scale), 1, extent);
        const last = Math.floor((extent - span) / grid) * grid;
        const start = clamp(Math.round((centre - span / 2) / grid) * grid, 0, last);
        return [start, start + span];
    };
    const [left, right] =
        place((rect.left + rect.right) / 2, wantedWidth, bounds.gridX, bounds.width);
    const [top, bottom] =
        place((rect.top + rect.bottom) / 2, wantedHeight, bounds.gridY, bounds.height);
    return conform({left, top, right, bottom}, bounds);
}

// Move a rectangle by an offset without changing its size. The near edges
// travel from grid line to grid line.
export function move(rect, dx, dy, bounds) {
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    const lastLeft = Math.floor((bounds.width - width) / bounds.gridX) * bounds.gridX;
    const lastTop = Math.floor((bounds.height - height) / bounds.gridY) * bounds.gridY;
    const left = clamp(Math.round((rect.left + dx) / bounds.gridX) * bounds.gridX, 0, lastLeft);
    const top = clamp(Math.round((rect.top + dy) / bounds.gridY) * bounds.gridY, 0, lastTop);
    const moved = {left, top, right: left + width, bottom: top + height};
    // A rectangle that ended on the edge of the image no longer does once it
    // has moved, so its far edges may need to go back onto the grid.
    return bounds.wholeBlocks ? conform(moved, bounds) : moved;
}

// Give a rectangle an exact size, as typed into a number field. A null size
// leaves that side as it is, unless a fixed shape derives it from the other.
// The near edges stay where they are when the image has room past them,
// and otherwise step back along the grid just far enough to make room, so
// that the typed size is met exactly whenever it fits in the image at all.
export function resize(rect, width, height, bounds) {
    let wantedWidth = width ?? rect.right - rect.left;
    let wantedHeight = height ?? rect.bottom - rect.top;
    if (bounds.ratio !== null) {
        if (width !== null) {
            wantedHeight = wantedWidth / bounds.ratio;
        } else if (height !== null) {
            wantedWidth = wantedHeight * bounds.ratio;
        }
    }

    const place = (near, size, grid, extent) => {
        const span = clamp(Math.round(size), 1, extent);
        const start = Math.min(near, Math.floor((extent - span) / grid) * grid);
        return [start, start + span];
    };
    const [left, right] = place(rect.left, wantedWidth, bounds.gridX, bounds.width);
    const [top, bottom] = place(rect.top, wantedHeight, bounds.gridY, bounds.height);
    return conform({left, top, right, bottom}, bounds);
}

// Resize a rectangle by dragging. The anchor is the point that stays put and
// the pointer is where the dragged corner or edge should go, both in stored
// coordinates. movesX and movesY say which axes are controlled by the drag, so
// a corner moves both and an edge moves one. Dragging past the anchor flips
// the rectangle over it.
//
// With fromCentre the anchor is the centre of the rectangle instead of its far
// side, and the rectangle grows and shrinks about that point on every axis
// controlled by the drag.
export function drag(rect, anchor, pointer, movesX, movesY, bounds, fromCentre = false) {
    const reach = fromCentre ? 2 : 1;
    let spanX = movesX ? (pointer.x - anchor.x) * reach : rect.right - rect.left;
    let spanY = movesY ? (pointer.y - anchor.y) * reach : rect.bottom - rect.top;

    if (bounds.ratio !== null) {
        if (movesX && movesY) {
            // Keep the corner inside the box between the anchor and the pointer.
            if (Math.abs(spanX) > Math.abs(spanY) * bounds.ratio) {
                spanX = Math.sign(spanX) * Math.abs(spanY) * bounds.ratio;
            } else {
                spanY = Math.sign(spanY) * Math.abs(spanX) / bounds.ratio;
            }
        } else if (movesX) {
            spanY = Math.abs(spanX) / bounds.ratio;
        } else if (movesY) {
            spanX = Math.abs(spanY) * bounds.ratio;
        }
    }

    const startOf = (fixed, span) => (fromCentre ? fixed - span / 2 : fixed);
    const dragged = {...rect};
    if (movesX) {
        dragged.left = startOf(anchor.x, spanX);
        dragged.right = dragged.left + spanX;
    }
    if (movesY) {
        dragged.top = startOf(anchor.y, spanY);
        dragged.bottom = dragged.top + spanY;
    }

    // An edge drag with a fixed shape resizes the other axis about its centre.
    if (bounds.ratio !== null && movesX !== movesY) {
        if (movesX) {
            const centre =
                clamp((rect.top + rect.bottom) / 2, spanY / 2, bounds.height - spanY / 2);
            dragged.top = centre - spanY / 2;
            dragged.bottom = centre + spanY / 2;
        } else {
            const centre = clamp((rect.left + rect.right) / 2, spanX / 2, bounds.width - spanX / 2);
            dragged.left = centre - spanX / 2;
            dragged.right = centre + spanX / 2;
        }
    }

    dragged.left = clamp(dragged.left, 0, bounds.width);
    dragged.right = clamp(dragged.right, 0, bounds.width);
    dragged.top = clamp(dragged.top, 0, bounds.height);
    dragged.bottom = clamp(dragged.bottom, 0, bounds.height);
    return conform(dragged, bounds);
}

// This function says whether a rectangle follows every rule except the shape.
// The shape is exempt because the grid can make it impossible to hold exactly.
export function isValid(rect, bounds) {
    const ints = [rect.left, rect.top, rect.right, rect.bottom].every(Number.isInteger);
    const inside = rect.left >= 0 && rect.top >= 0 && rect.right <= bounds.width &&
        rect.bottom <= bounds.height;
    const ordered = rect.left < rect.right && rect.top < rect.bottom;
    const onGrid = rect.left % bounds.gridX === 0 && rect.top % bounds.gridY === 0;
    const farOnGrid = !bounds.wholeBlocks ||
        ((rect.right % bounds.gridX === 0 || rect.right === bounds.width) &&
         (rect.bottom % bounds.gridY === 0 || rect.bottom === bounds.height));
    return ints && inside && ordered && onGrid && farOnGrid;
}
