// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file is the user interface. It shows the image on an area called the
// stage, lets the user place a crop rectangle on it and choose in a side
// panel what else to keep, and hands the work to the worker, which is a
// background thread that runs worker.js.
//
// The rectangle is kept in the coordinates of the stored image. A file can ask
// to be displayed turned or mirrored, so the image on screen may be in a
// different frame. selection.js describes both frames and converts between
// them.

import {describeTogether, formatBytes} from './metadata.js';
import * as presets from './presets.js';
import * as selection from './selection.js';
import {buildZip} from './zip.js';

const element = (id) => document.getElementById(id);

// The page holds a notice for browsers that never get this far, and a running
// script begins by putting it away.
element('startup-problem').hidden = true;

const welcome = element('welcome');
const workspace = element('workspace');
const stage = element('stage');
const canvas = element('canvas');
const picture = element('picture');
const pictureFallback = element('picture-fallback');
const blockGrid = element('block-grid');
const shade = element('shade');
const selectionBox = element('selection');
const sizeTag = element('size-tag');
const stageNote = element('stage-note');
const stageHelp = element('stage-help');
const fileInput = element('file-input');
const fields = {
    left: element('field-left'),
    top: element('field-top'),
    width: element('field-width'),
    height: element('field-height'),
};
const shapeSelect = element('shape');
const shapeTurn = element('shape-turn');
const wholeBlocks = element('whole-blocks');
const segmentList = element('segment-list');
const thumbnailsSelect = element('thumbnails');
const trailingSelect = element('trailing');
const cropButton = element('crop');
const guidesSelect = element('guides');
const optimizeBox = element('optimize');
const memberSelect = element('member');
const saveAsSelect = element('save-as');
const stopButton = element('stop');
const returnButton = element('return-to-image');
const presetSelect = element('preset');
const presetDelete = element('preset-delete');
const presetSave = element('preset-save');
const presetForm = element('preset-form');
const presetName = element('preset-name');
const presetUndo = element('preset-undo');
const helpDialog = element('help');
const tooltip = element('tooltip');

const PAGE_TITLE = document.title;

// A phone has a touch screen and no keyboard, and the page words its hints for
// that. The user agent says whether the browser is on a phone. A visitor who
// asks a phone browser for the desktop site gets the user agent of a desktop,
// and with it the wording for a keyboard and a mouse. The class tells the
// style sheet which of the two wordings to show.
const touchOnly = navigator.userAgentData ? navigator.userAgentData.mobile :
                                            /Android|iPhone|iPod|Mobile/.test(navigator.userAgent);
document.documentElement.classList.toggle('touch-only', touchOnly);

// This much space in pixels is kept clear around the image when it is fitted
// to the stage.
const FIT_MARGIN = 28;
// On a phone the system takes a swipe that starts at the left or right edge
// of the screen as a step back in the history, and a page cannot switch that
// off. A wider margin at the sides keeps the handles of a fitted image out
// of the strip where such a swipe starts.
const FIT_MARGIN_AT_SCREEN_EDGE = 44;
// An image smaller than the stage is enlarged to fill it, up to this scale.
const LARGEST_FIT_SCALE = 4;
const LARGEST_SCALE = 32;
// This is how far the pointer has to travel before a press on the image
// starts a new rectangle, so that a stray click does not replace the
// selection.
const DRAW_THRESHOLD = 4;
// JPEG codes an image in blocks, and a crop has to start on a boundary between
// them. The grid of those boundaries is drawn over the image once its cells
// are at least this many screen pixels wide, which keeps it out of the way
// until the user zooms in to place an edge.
const GRID_VISIBLE_FROM = 24;
// When the browser cannot display a file, the page decodes a preview itself,
// and this is the longest side of that preview.
const FALLBACK_PREVIEW_SIDE = 4096;
// A dragged edge that comes this close to an edge of the image, in screen
// pixels, goes all the way to it.
const EDGE_PULL = 8;
// While a drag holds the pointer this close to an edge of the stage, the view
// pans so that the drag can continue beyond the visible part.
const PAN_ZONE = 28;
const PAN_SPEED = 16;
// Two presses on a handle within this time and distance count as a double
// click.
const DOUBLE_PRESS_TIME = 400;
const DOUBLE_PRESS_DISTANCE = 6;
// Steps of the same kind that follow each other within this time are undone
// together, so that holding an arrow key makes one step to undo.
const MERGE_TIME = 1000;
const HISTORY_LIMIT = 200;

const worker = new Worker(new URL('./worker.js', import.meta.url), {type: 'module'});

// This is the open file and everything derived from it, or null on the
// welcome screen. Its token ties replies from the worker to this file.
let current = null;
// The worker has been asked to open this file and has not yet replied. It
// replaces the open file once its header has been read, and is dropped when it
// cannot be read, which leaves the open file as it was.
let pending = null;
let lastToken = 0;
// This counts the attempts to open something. Checking a set of files takes
// a while, and an attempt that finds a later one under way gives up.
let lastAttempt = 0;

// This is where the image sits on the stage. A point of the displayed image
// appears at its coordinates times scale, plus x and y. While fitted is true
// the image is refitted whenever the stage changes size.
const view = {
    scale: 1,
    x: 0,
    y: 0,
    fitted: true
};

// This is the drag in progress, or null. Every gesture records the rectangle
// at its start, so that Escape can put it back.
let gesture = null;
const activePointers = new Map();
let lastPress = null;
let panLoopRunning = false;
let spaceHeld = false;
let cropping = false;
// This is a run that crops several files one after another, or null when none
// is under way. Its stopped flag asks the run to end after the file in hand.
let batchRun = null;
// These are the addresses of the saved files. The browser keeps each one alive
// until it is released.
let savedUrls = [];

// This holds the rectangle produced by each shape setting since the user last
// placed the rectangle by hand. Going back to a setting brings its rectangle
// back, so that turning a shape twice or trying several shapes in a row ends
// where it began instead of shrinking a little each time.
const shapeMemory = new Map();
let shapeInUse = 'free';

// These are the states that undo and redo step through. A state is the
// rectangle together with the settings that decide which rectangles are
// allowed.
const undoSteps = {
    past: [],
    future: [],
    now: null,
    mergeKind: null,
    mergeTime: 0
};

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

// This function says whether a file is open and its header has arrived, which
// is when there is an image to act on.
const ready = () => current !== null && current.transform !== null;


// Opening a file

// Say what is being opened, once that has taken long enough to be noticed,
// or stop saying so with null. A large file takes a moment to read and
// nothing else on the page changes until its header is in.
let openingTimer = 0;

function showOpening(text) {
    clearTimeout(openingTimer);
    const status = element('open-status');
    status.hidden = true;
    if (current && text === null) {
        showStageNote(current.previewNote);
    }
    if (text === null) {
        return;
    }
    openingTimer = setTimeout(() => {
        if (current) {
            showStageNote(text, false);
        }
        status.hidden = false;
        status.textContent = text;
    }, 300);
}

// This function gives the state of a file that is about to be shown. The
// fields that describe the image are filled in once its header has been read.
function unopened(file) {
    return {
        token: ++lastToken,
        file,
        url: null,
        image: null,
        transform: null,
        bounds: null,
        rect: null,
        contents: null,
        complete: false,
        scanCount: 0,
        dropKinds: new Set(),
        usesFallback: false,
        lockedRatio: 1,
        previewNote: null,
        // When several files are opened together they share the rectangle, and
        // the page calls them a batch. This holds the files of the batch and
        // the position of the one on the stage. It stays null for one file.
        batch: null,
        // This is a remark to show the user once the file is on the stage.
        note: null,
        // This is the id of this image's history entry. A new image receives
        // the id when it is first shown, and an image brought back by the back
        // or forward button has it from the start.
        entry: null,
    };
}

function openFile(file, note = null, entry = null) {
    lastAttempt++;
    showOpenProblem(null);
    showOpening(`Opening ${file.name}`);
    pending = unopened(file);
    pending.note = note;
    pending.entry = entry;
    worker.postMessage({type: 'open', token: pending.token, file});
}

function closeCurrent() {
    if (current) {
        URL.revokeObjectURL(current.url);
    }
    current = null;
    gesture = null;
    cropping = false;
    batchRun = null;
    picture.removeAttribute('src');
    shapeMemory.clear();
    shapeInUse = 'free';
    showSaved(null);
}

function showWelcome() {
    workspace.hidden = true;
    welcome.hidden = false;
    returnButton.hidden = true;
    element('file-facts').hidden = true;
    element('open-another').hidden = true;
    element('skip-link').hidden = true;
    document.title = PAGE_TITLE;
}

// Say why a file could not be opened, or clear what was said with null. The
// words go on the welcome screen, or over the stage when an image is open
// and stays open.
function showOpenProblem(text) {
    const place = element(current ? 'stage-problem' : 'open-problem');
    for (const problem of [element('open-problem'), element('stage-problem')]) {
        problem.hidden = text === null || problem !== place;
        problem.textContent = problem === place ? text ?? '' : '';
    }
}

// Make a file the open one and give it a fresh rectangle. The grid says
// where a crop may start, in pixels of the stored image.
function beginWith(opened, orientation, grid) {
    // The file that was waiting has turned out to be readable, so it takes
    // the place of the one that was open.
    keepForReturn();
    closeCurrent();
    current = opened;

    const {image} = current;
    current.transform = selection.orientationTransform(orientation, image.width, image.height);
    current.bounds = {
        width: image.width,
        height: image.height,
        gridX: grid.x,
        gridY: grid.y,
        wholeBlocks: false,
        ratio: null,
    };
    current.rect = selection.wholePicture(current.bounds);

    shapeSelect.value = 'free';
    shapeTurn.setAttribute('aria-pressed', 'false');
    shapeTurn.disabled = true;
    wholeBlocks.checked = false;
    thumbnailsSelect.value = 'redraw';
    trailingSelect.value = 'drop';
    element('crop-problem').hidden = true;
    element('file-warning').hidden = true;
    showSaved(null);
    showStageNote(null);
    setCropping(false);

    undoSteps.past = [];
    undoSteps.future = [];
    undoSteps.now = snapshot();
    undoSteps.mergeKind = null;
    showHistoryButtons();

    welcome.hidden = true;
    workspace.hidden = false;
    element('file-facts').hidden = false;
    element('open-another').hidden = false;
    element('skip-link').hidden = false;
    showMembers();
    showPicture();
    showPresets();

    if (current.entry === null) {
        const unsuited = applyAddressCrop();
        showOpenProblem([current.note, unsuited].filter(Boolean).join(' ') || null);
        enterHistory();
    } else {
        showOpenProblem(current.note);
        resumeFromHistory();
    }
}

// Put the image of the open file on the stage and its facts in the
// masthead.
function showPicture() {
    const {file, batch} = current;
    current.url = URL.createObjectURL(file);
    element('file-name').textContent = file.name;
    document.title =
        batch ? `${batch.members.length} images, ${PAGE_TITLE}` : `${file.name}, ${PAGE_TITLE}`;
    showFileSummary();

    const label = `Preview of ${file.name}`;
    picture.alt = label;
    pictureFallback.setAttribute('aria-label', label);
    pictureFallback.hidden = true;
    picture.hidden = false;
    picture.src = current.url;
    showFallbackIfUndecodable(current.token);
}

function onHeader(message) {
    if (!pending || message.token !== pending.token) {
        return;
    }
    showOpening(null);
    const opened = pending;
    pending = null;
    opened.image = message.image;
    beginWith(
        opened,
        message.contents.orientation,
        {x: message.image.gridWidth, y: message.image.gridHeight}
    );
    showContents(message.contents, false);
    fitView();
}


// Several files with one rectangle

const greatestCommonDivisor = (a, b) => (b === 0 ? a : greatestCommonDivisor(b, a % b));
const leastCommonMultiple = (a, b) => a / greatestCommonDivisor(a, b) * b;

// Write a list of file names for a sentence. A long list is cut short and ends
// with the number of omitted files.
function listOfNames(names) {
    const shown = names.slice(0, 3);
    if (names.length > shown.length) {
        shown.push(`${names.length - shown.length} more`);
    }
    return listInWords(shown);
}

// Open several files to crop them alike. One rectangle can serve files that
// store an image of the same size and ask for it to be shown the same way
// up, so the files are sorted by that and the largest group is opened. The
// user is told which files stayed behind.
async function openFiles(files) {
    if (files.length === 0) {
        return;
    }
    if (files.length === 1) {
        openFile(files[0]);
        return;
    }
    const attempt = ++lastAttempt;
    pending = null;
    showOpenProblem(null);
    showOpening(`Checking ${files.length} files`);
    const replies = await Promise.all(files.map((file) => ask({type: 'probe', file})));
    if (attempt !== lastAttempt) {
        return;
    }
    showOpening(null);

    const groups = new Map();
    const unreadable = [];
    replies.forEach((reply, index) => {
        const file = files[index];
        if (reply.type === 'failed') {
            unreadable.push(file.name);
            return;
        }
        const {image, contents} = reply;
        const key = `${image.width} ${image.height} ${contents.orientation}`;
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push({file, image, contents});
    });
    if (groups.size === 0) {
        showOpenProblem(`None of the ${files.length} files could be read as a JPEG.`);
        return;
    }
    // Among groups of one size the one that came first wins.
    const members =
        [...groups.values()].reduce((best, group) => (group.length > best.length ? group : best));
    const unlike = [...groups.values()].filter(
                                           (group) => group !== members
    ).flat().map((member) => member.file.name);

    const leftOut = unlike.length + unreadable.length;
    let note = null;
    if (leftOut > 0) {
        note = `${leftOut} of ${files.length} files ${leftOut === 1 ? 'was' : 'were'} left out.`;
        if (unlike.length > 0) {
            note += ` ${listOfNames(unlike)} ${
                        unlike.length === 1 ? 'differs' : 'differ'} in size or rotation from ` +
                `${members.length === 1 ? members[0].file.name : 'the rest'}.`;
        }
        if (unreadable.length > 0) {
            note += ` ${listOfNames(unreadable)} could not be read as a JPEG.`;
        }
    }

    if (members.length === 1) {
        openFile(members[0].file, note);
    } else {
        beginBatch(members, note);
    }
}

// Put a batch on the stage, with its first file showing.
function beginBatch(members, note, entry = null) {
    const [first] = members;
    const opened = unopened(first.file);
    opened.image = first.image;
    opened.complete = true;
    opened.batch = {members, shown: 0};
    opened.note = note;
    opened.entry = entry;
    // A crop has to start on the block grid of every file, and files of one
    // size can still differ in how coarse their grids are.
    beginWith(opened, first.contents.orientation, {
        x: members.map((member) => member.image.gridWidth).reduce(leastCommonMultiple),
        y: members.map((member) => member.image.gridHeight).reduce(leastCommonMultiple),
    });
    showContents(describeTogether(members.map((member) => member.contents)), true);
    fitView();
}

// Fill in the controls that step through the files of a batch, or hide them
// when one file is open.
function showMembers() {
    const {batch} = current;
    element('member-choice').hidden = batch === null;
    element('save-as-choice').hidden = batch === null;
    if (batch === null) {
        return;
    }
    memberSelect.replaceChildren(...batch.members.map((member, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = member.file.name;
        return option;
    }));
    showMemberPosition();
}

function showMemberPosition() {
    const {members, shown} = current.batch;
    memberSelect.value = String(shown);
    element('member-count').textContent = `${shown + 1} of ${members.length}`;
}

// Put another file of the batch on the stage. The rectangle and everything
// chosen in the side panel stay as they are, because they belong to the
// batch as a whole.
function showMember(index) {
    const {batch} = current;
    if (index === batch.shown) {
        return;
    }
    const member = batch.members[index];
    batch.shown = index;
    URL.revokeObjectURL(current.url);
    // The worker may still be drawing a preview for the previous file, and a
    // new token makes the page ignore it.
    current.token = ++lastToken;
    current.file = member.file;
    current.image = member.image;
    current.usesFallback = false;
    showStageNote(null);
    showMemberPosition();
    showPicture();
    announce(`${member.file.name}, ${index + 1} of ${batch.members.length}`);
}

// Step forward or back through the batch. Past either end the steps go
// round to the other.
function stepMember(step) {
    if (!current.batch) {
        return;
    }
    const {members, shown} = current.batch;
    showMember((shown + step + members.length) % members.length);
}

memberSelect.addEventListener('change', () => showMember(Number(memberSelect.value)));
element('member-previous').addEventListener('click', () => stepMember(-1));
element('member-next').addEventListener('click', () => stepMember(1));


function onDetails(message) {
    current.complete = true;
    current.scanCount = message.scanCount;
    showContents(message.contents, true);
    showFileSummary();
    const warning = element('file-warning');
    warning.hidden = message.warnings.length === 0;
    warning.textContent = message.warnings.length === 0 ?
        '' :
        `The file looks damaged. While reading it, libjpeg-turbo reported “${
            message.warnings.join('” and “')}”. ` +
            'A crop contains the part that could be read.';
}

function describeSampling(image) {
    const [first, ...rest] = image.components;
    const plainChroma =
        rest.length === 2 && rest.every((c) => c.horizontal === 1 && c.vertical === 1);
    if (image.colorSpace !== 'YCbCr' || !plainChroma) {
        return image.colorSpace;
    }
    const names = {
        '1x1': '4:4:4',
        '2x1': '4:2:2',
        '2x2': '4:2:0',
        '1x2': '4:4:0',
        '4x1': '4:1:1',
        '4x2': '4:1:0'
    };
    const name = names[`${first.horizontal}x${first.vertical}`];
    return name ? `YCbCr ${name}` : 'YCbCr';
}

function showFileSummary() {
    const {image, transform, file, scanCount} = current;
    const parts = [
        `${transform.displayWidth} × ${transform.displayHeight} px`,
        formatBytes(file.size),
        describeSampling(image),
    ];
    if (image.precision !== 8) {
        parts.push(`${image.precision} bit`);
    }
    if (image.progressive) {
        parts.push(scanCount > 0 ? `progressive in ${scanCount} scans` : 'progressive');
    }
    if (image.arithmetic) {
        parts.push('arithmetic coding');
    }
    element('file-summary').textContent = parts.join(', ');
}

// libjpeg-turbo reads more kinds of JPEG than browsers do. Files with
// arithmetic coding or 12 bit samples are the usual cases. Browsers differ in
// how they report such a file. Some reject the decode request, while Chromium
// accepts it, because the header parses, and then draws nothing. The test is
// therefore to draw the image onto one canvas pixel and see whether the pixel
// turned opaque, and when it did not, the worker supplies the pixels instead.
async function showFallbackIfUndecodable(token) {
    let drawn = false;
    try {
        await picture.decode();
        const probe = document.createElement('canvas');
        probe.width = 1;
        probe.height = 1;
        const context = probe.getContext('2d', {willReadFrequently: true});
        context.drawImage(picture, 0, 0, 1, 1);
        drawn = context.getImageData(0, 0, 1, 1).data[3] !== 0;
    } catch {
        drawn = false;
    }
    // An image that has since been replaced also ends up here.
    if (drawn || !current || current.token !== token || current.usesFallback) {
        return;
    }
    current.usesFallback = true;
    // The worker has the bytes of a file that was opened alone. A file of a
    // batch is handed over for this one job.
    const file = current.batch ? current.file : null;
    worker.postMessage({type: 'preview', token, maxSide: FALLBACK_PREVIEW_SIDE, file});
}

// Show a remark under the stage, in place of the line of help that is
// usually there, or bring the help back with null. A remark about the
// preview of the open file is remembered, so that it can come back after a
// passing remark has taken its place.
function showStageNote(text, aboutPreview = true) {
    if (aboutPreview && current) {
        current.previewNote = text;
    }
    stageNote.hidden = text === null;
    stageHelp.hidden = text !== null;
    stageNote.textContent = text ?? '';
}

function onPreview(message) {
    pictureFallback.width = message.width;
    pictureFallback.height = message.height;
    const pixels =
        new ImageData(new Uint8ClampedArray(message.pixels), message.width, message.height);
    pictureFallback.getContext('2d').putImageData(pixels, 0, 0);
    picture.hidden = true;
    pictureFallback.hidden = false;
    showStageNote('The browser cannot display this kind of JPEG, so this page drew the preview.');
    render();
}


// What the file holds besides the image

function listInWords(items) {
    if (items.length <= 1) {
        return items.join('');
    }
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function showContents(contents, complete) {
    current.contents = contents;

    const rows = contents.groups.map((group) => {
        const row = document.createElement('label');
        row.className = 'check';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = !current.dropKinds.has(group.kind);
        box.addEventListener('change', () => {
            if (box.checked) {
                current.dropKinds.delete(group.kind);
            } else {
                current.dropKinds.add(group.kind);
            }
        });
        const text = document.createElement('span');
        const size = document.createElement('span');
        size.className = 'size';
        size.textContent =
            current.batch ? `${formatBytes(group.size)} in all` : formatBytes(group.size);
        // The spaces keep a screen reader from running the parts together.
        text.append(group.title, ' ', size, ' ');
        let detail = group.detail;
        if (group.kind === 'exif' && contents.orientation !== 1) {
            detail += '. The rotation of the image is kept either way.';
        }
        if (detail) {
            const small = document.createElement('small');
            small.textContent = detail;
            text.append(small);
        }
        row.append(box, text);
        return row;
    });
    segmentList.replaceChildren(...rows);

    const status = element('contents-status');
    if (!complete) {
        status.textContent = 'Reading the rest of the file.';
    } else if (rows.length === 0) {
        status.textContent =
            current.batch ? 'These files have no metadata.' : 'This file has no metadata.';
    } else {
        status.textContent = current.batch ? 'Ticked items are copied to each new file.' :
                                             'Ticked items are copied to the new file.';
    }

    const thumbnailChoice = element('thumbnail-choice');
    thumbnailChoice.hidden = contents.thumbnails.length === 0;
    if (contents.thumbnails.length > 0) {
        const removedOnRedraw =
            contents.thumbnails.filter((place) => place === 'XMP' || place === 'JFIF');
        element('thumbnail-hint').textContent =
            (current.batch ? 'Applies to every file that has one. ' : '') +
            `Stored in ${listInWords(contents.thumbnails)}.` +
            (removedOnRedraw.length > 0 ?
                 ` Redrawing removes the one in ${listInWords(removedOnRedraw)}.` :
                 '');
    }

    // Only the headers of the files of a batch have been read, so whether
    // anything follows their images is not known, and the choice is offered.
    const trailingChoice = element('trailing-choice');
    trailingChoice.hidden = contents.trailing === null && !current.batch;
    if (current.batch) {
        element('trailing-hint').textContent = 'Applies to every file that has such data.';
    } else if (contents.trailing !== null) {
        const {size, extraPictures} = contents.trailing;
        element('trailing-hint').textContent = extraPictures > 0 ?
            `${extraPictures === 1 ? 'One more image' : `${extraPictures} more images`}, ${
                formatBytes(size)} in all.` :
            `${formatBytes(size)} of other data.`;
    }
}


// Placing the image on the stage

const sideMargin = () => (touchOnly ? FIT_MARGIN_AT_SCREEN_EDGE : FIT_MARGIN);

function fitScale() {
    const {displayWidth, displayHeight} = current.transform;
    const scale = Math.min(
        (stage.clientWidth - 2 * sideMargin()) / displayWidth,
        (stage.clientHeight - 2 * FIT_MARGIN) / displayHeight,
        LARGEST_FIT_SCALE
    );
    return Math.max(scale, 0.001);
}

const smallestScale = () => Math.min(fitScale(), 1) / 2;

// Keep the image centred on an axis where it is smaller than the stage,
// and otherwise keep its edge from being dragged far inside the stage.
function settleView() {
    const {displayWidth, displayHeight} = current.transform;
    const settle = (offset, pictureSize, stageSize, margin) => {
        if (pictureSize <= stageSize - 2 * margin) {
            return (stageSize - pictureSize) / 2;
        }
        const slack = Math.min(stageSize / 3, 120);
        return clamp(offset, stageSize - pictureSize - slack, slack);
    };
    view.x = settle(view.x, displayWidth * view.scale, stage.clientWidth, sideMargin());
    view.y = settle(view.y, displayHeight * view.scale, stage.clientHeight, FIT_MARGIN);
}

function fitView() {
    view.scale = fitScale();
    view.fitted = true;
    settleView();
    render();
}

// Change the scale while keeping the point of the image under the given
// stage position where it is.
function zoomAbout(scale, stageX, stageY) {
    const next = clamp(scale, smallestScale(), LARGEST_SCALE);
    const pictureX = (stageX - view.x) / view.scale;
    const pictureY = (stageY - view.y) / view.scale;
    view.scale = next;
    view.x = stageX - pictureX * next;
    view.y = stageY - pictureY * next;
    view.fitted = false;
    settleView();
    render();
}

// Zoom from a button or a key, where there is no pointer to zoom about. The
// middle of the rectangle stays put when it is in view, so that zooming in
// leads to the crop, and the middle of the stage does otherwise.
function zoomBy(factor) {
    const rect = current.transform.rectToDisplay(current.rect);
    const x = view.x + (rect.left + rect.right) / 2 * view.scale;
    const y = view.y + (rect.top + rect.bottom) / 2 * view.scale;
    const inView = x >= 0 && x <= stage.clientWidth && y >= 0 && y <= stage.clientHeight;
    zoomAbout(
        view.scale * factor,
        inView ? x : stage.clientWidth / 2,
        inView ? y : stage.clientHeight / 2
    );
}

// Fill the stage with the rectangle, with room around it for the handles and
// for a look at what lies just outside.
function zoomToRectangle() {
    const rect = current.transform.rectToDisplay(current.rect);
    const margin = Math.min(48, stage.clientWidth / 6, stage.clientHeight / 6);
    const scale = Math.min(
        (stage.clientWidth - 2 * margin) / (rect.right - rect.left),
        (stage.clientHeight - 2 * margin) / (rect.bottom - rect.top)
    );
    view.scale = clamp(scale, smallestScale(), LARGEST_SCALE);
    view.x = stage.clientWidth / 2 - (rect.left + rect.right) / 2 * view.scale;
    view.y = stage.clientHeight / 2 - (rect.top + rect.bottom) / 2 * view.scale;
    view.fitted = false;
    settleView();
    render();
}

// Pan just far enough to bring a point of the displayed image into view.
// Changes made from the keyboard call this, because a keyboard cannot pan.
function reveal(point) {
    const margin = Math.min(48, stage.clientWidth / 4, stage.clientHeight / 4);
    const x = view.x + point.x * view.scale;
    const y = view.y + point.y * view.scale;
    const moveX = x < margin ? margin - x : Math.min(0, stage.clientWidth - margin - x);
    const moveY = y < margin ? margin - y : Math.min(0, stage.clientHeight - margin - y);
    if (moveX === 0 && moveY === 0) {
        return;
    }
    view.x += moveX;
    view.y += moveY;
    view.fitted = false;
    settleView();
    render();
}

function stagePoint(event) {
    const box = stage.getBoundingClientRect();
    return {
        x: event.clientX - box.left - stage.clientLeft,
        y: event.clientY - box.top - stage.clientTop
    };
}

const toPicture = (point) =>
    ({x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale});

// This function gives the step size of the selection along each displayed
// axis.
function displaySteps() {
    const {gridX, gridY} = current.bounds;
    return current.transform.swapsAxes ? {across: gridY, down: gridX} :
                                         {across: gridX, down: gridY};
}


// Drawing

let renderQueued = false;

function render() {
    if (renderQueued || !current) {
        return;
    }
    renderQueued = true;
    requestAnimationFrame(() => {
        renderQueued = false;
        if (ready()) {
            draw();
        }
    });
}

// Composition guides are drawn in a square coordinate system 100 units wide
// that is stretched over the rectangle. Lines at fixed fractions need only
// those fractions. The golden triangles need the real proportions, because
// their short lines meet the diagonal at a right angle.
function guidePath(kind, width, height) {
    const grid = (fractions) => fractions.map((f) => `M${f * 100} 0V100M0 ${f * 100}H100`).join('');
    if (kind === 'thirds') {
        return grid([1 / 3, 2 / 3]);
    }
    if (kind === 'golden') {
        return grid([0.381966, 0.618034]);
    }
    if (kind === 'centre') {
        return grid([0.5]);
    }
    if (kind === 'diagonals') {
        return 'M0 0L100 100M100 0L0 100';
    }
    if (kind === 'triangles') {
        // This is how far along the diagonal, from its lower left end, the line
        // from the top left corner meets it.
        const along = 100 * height * height / (width * width + height * height);
        return `M0 100L100 0M0 0L${along} ${100 - along}M100 100L${100 - along} ${along}`;
    }
    return '';
}

function draw() {
    const {transform, bounds, image} = current;
    const scale = view.scale;
    const px = (value) => `${value}px`;

    canvas.style.left = px(view.x);
    canvas.style.top = px(view.y);
    canvas.style.width = px(transform.displayWidth * scale);
    canvas.style.height = px(transform.displayHeight * scale);

    // The image element has the stored size and is turned and flipped into the
    // displayed frame by the same matrix as the selection.
    const shown = current.usesFallback ? pictureFallback : picture;
    shown.style.width = px(image.width * scale);
    shown.style.height = px(image.height * scale);
    shown.style.transform =
        `matrix(${transform.a}, ${transform.b}, ${transform.c}, ${transform.d}, ` +
        `${transform.shiftX * scale}, ${transform.shiftY * scale})`;
    shown.classList.toggle('sharp', scale >= 3);

    // Grid lines are measured from the displayed corner where the stored top
    // left corner ends up, because that is where the block grid starts.
    const steps = displaySteps();
    const cell = Math.min(steps.across, steps.down) * scale;
    const edges = transform.displayEdges();
    const origin = [edges.left, edges.top];
    blockGrid.style.opacity = cell >= GRID_VISIBLE_FROM ? clamp(cell / 80, 0.3, 0.8) : 0;
    blockGrid.style.backgroundSize = `${steps.across * scale}px ${steps.down * scale}px`;
    blockGrid.style.backgroundPosition = `${origin.includes('right') ? 'right' : 'left'} ${
        origin.includes('bottom') ? 'bottom' : 'top'}`;

    const rect = transform.rectToDisplay(current.rect);
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    shade.style.left = px(rect.left * scale);
    shade.style.top = px(rect.top * scale);
    shade.style.width = px(width * scale);
    shade.style.height = px(height * scale);
    selectionBox.style.left = px(view.x + rect.left * scale);
    selectionBox.style.top = px(view.y + rect.top * scale);
    selectionBox.style.width = px(width * scale);
    selectionBox.style.height = px(height * scale);

    const edgeSteps = selection.displayEdgeSteps(transform, bounds);
    for (const edge of ['left', 'top', 'right', 'bottom']) {
        selectionBox.classList.toggle(`held-${edge}`, edgeSteps[edge] > 1);
    }
    selectionBox.classList.toggle('covers-all', coversWholePicture(current.rect));
    selectionBox.classList.toggle('narrow', width * scale < 64);
    selectionBox.classList.toggle('short', height * scale < 64);
    selectionBox.classList.toggle(
        'tag-inside',
        view.y + rect.bottom * scale + 44 > stage.clientHeight
    );
    sizeTag.textContent = `${width} × ${height}`;

    const guides = guidePath(guidesSelect.value, width, height);
    element('guide-shadow').setAttribute('d', guides);
    element('guide-line').setAttribute('d', guides);

    const values = {left: rect.left, top: rect.top, width, height};
    for (const [name, field] of Object.entries(fields)) {
        if (field.dataset.typing !== 'true') {
            field.value = values[name];
        }
    }

    showPresetInPlace();
    element('keeps').textContent = coversWholePicture(current.rect) ?
        `Keeps the whole image, ${width} × ${height} px.` :
        `Keeps ${width} × ${height} px of ${transform.displayWidth} × ${transform.displayHeight}.`;

    const stepText = steps.across === steps.down ?
        `${steps.across} px` :
        `${steps.across} px across and ${steps.down} px down`;
    const hint = element('grid-hint');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    hint.replaceChildren(
        swatch,
        bounds.wholeBlocks ? `All four edges move in steps of ${stepText}.` :
                             `The thicker gold edges move in steps of ${stepText}.`
    );

    element('zoom-level').textContent = `${Math.round(scale * 100)}%`;
    element('zoom-fit').setAttribute('aria-pressed', String(view.fitted));
}


// Telling a screen reader what changed

let announceTimer = 0;

// Say something through the live region of the page. A short wait lets a
// run of changes, such as a held arrow key, end before anything is read.
function announce(text) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => {
        element('announcer').textContent = text;
    }, 400);
}

function describeRect() {
    const rect = current.transform.rectToDisplay(current.rect);
    return `${rect.right - rect.left} by ${rect.bottom - rect.top} pixels, ` +
        `${rect.left} from the left and ${rect.top} from the top`;
}


// Undo and redo

const shapeIsTurned = () => shapeTurn.getAttribute('aria-pressed') === 'true';

function snapshot() {
    return {
        rect: {...current.rect},
        shape: shapeSelect.value,
        turned: shapeIsTurned(),
        wholeBlocks: wholeBlocks.checked,
        lockedRatio: current.lockedRatio,
    };
}

function showHistoryButtons() {
    element('undo').disabled = undoSteps.past.length === 0;
    element('redo').disabled = undoSteps.future.length === 0;
}

// Record the present state as a step that undo can go back over. Call this
// when a change is complete, which for a drag is when it ends. Steps that
// give the same kind and follow each other closely are merged into one.
function commit(kind = null) {
    const state = snapshot();
    if (JSON.stringify(state) === JSON.stringify(undoSteps.now)) {
        return;
    }
    const now = performance.now();
    const merges =
        kind !== null && kind === undoSteps.mergeKind && now - undoSteps.mergeTime < MERGE_TIME;
    if (!merges) {
        undoSteps.past.push(undoSteps.now);
    }
    if (undoSteps.past.length > HISTORY_LIMIT) {
        undoSteps.past.shift();
    }
    undoSteps.future = [];
    undoSteps.now = state;
    undoSteps.mergeKind = kind;
    undoSteps.mergeTime = now;
    showHistoryButtons();
}

function restore(state) {
    shapeSelect.value = state.shape;
    shapeTurn.setAttribute('aria-pressed', String(state.turned));
    shapeTurn.disabled = state.shape === 'free' || state.shape === '1:1';
    wholeBlocks.checked = state.wholeBlocks;
    current.lockedRatio = state.lockedRatio;
    current.bounds.wholeBlocks = state.wholeBlocks;
    current.bounds.ratio = chosenRatio();
    current.rect = {...state.rect};
    shapeMemory.clear();
    shapeInUse = shapeKey();
    undoSteps.mergeKind = null;
    showHistoryButtons();
    render();
    announce(describeRect());
}

function undo() {
    if (!ready() || gesture || undoSteps.past.length === 0) {
        return;
    }
    undoSteps.future.push(undoSteps.now);
    undoSteps.now = undoSteps.past.pop();
    restore(undoSteps.now);
}

function redo() {
    if (!ready() || gesture || undoSteps.future.length === 0) {
        return;
    }
    undoSteps.past.push(undoSteps.now);
    undoSteps.now = undoSteps.future.pop();
    restore(undoSteps.now);
}

element('undo').addEventListener('click', undo);
element('redo').addEventListener('click', redo);


// Changing the selection

// Place the rectangle after a change made by hand.
function setRect(rect) {
    const now = current.rect;
    if (rect.left === now.left && rect.top === now.top && rect.right === now.right &&
        rect.bottom === now.bottom) {
        return;
    }
    shapeMemory.clear();
    current.rect = rect;
    render();
}

// Resize from a fixed point to a moving one, both given in the displayed
// frame. movesAcross and movesDown say which displayed axes are affected by
// the change. The options can ask for the fixed point to be the centre of the
// rectangle, and for a displayed shape to hold for this one change when the
// shape setting is free.
function resizeBetween(startRect, anchor, pointer, movesAcross, movesDown, options = {}) {
    const {transform} = current;
    let {bounds} = current;
    if (options.shape && bounds.ratio === null) {
        bounds = {...bounds, ratio: transform.swapsAxes ? 1 / options.shape : options.shape};
    }
    setRect(selection.drag(
        startRect,
        transform.toStored(anchor.x, anchor.y),
        transform.toStored(pointer.x, pointer.y),
        transform.swapsAxes ? movesDown : movesAcross,
        transform.swapsAxes ? movesAcross : movesDown,
        bounds,
        options.fromCentre === true
    ));
}

function moveBy(startRect, across, down) {
    const offset = current.transform.vectorToStored(across, down);
    setRect(selection.move(startRect, offset.x, offset.y, current.bounds));
}

function coversWholePicture(rect) {
    const {width, height} = current.bounds;
    return rect.left === 0 && rect.top === 0 && rect.right === width && rect.bottom === height;
}

// Describe a handle by where it sits on the displayed rectangle. The handle at
// x 0 and y 0 is the top left corner and the one at x 0.5 sits on a horizontal
// edge and moves that edge up and down.
function handleGeometry(handle, rect) {
    const x = Number(handle.dataset.x);
    const y = Number(handle.dataset.y);
    return {
        movesAcross: x !== 0.5,
        movesDown: y !== 0.5,
        position: {
            x: rect.left + x * (rect.right - rect.left),
            y: rect.top + y * (rect.bottom - rect.top),
        },
        anchor: {
            x: x === 0 ? rect.right : rect.left,
            y: y === 0 ? rect.bottom : rect.top,
        },
        edgeAcross: x === 0 ? 'left' :
            x === 1         ? 'right' :
                              null,
        edgeDown: y === 0 ? 'top' :
            y === 1       ? 'bottom' :
                            null,
    };
}

function nudgeHandle(handle, across, down, factor) {
    const {transform, bounds} = current;
    const geometry = handleGeometry(handle, transform.rectToDisplay(current.rect));
    const steps = selection.displayEdgeSteps(transform, bounds);
    const pointer = {
        x: geometry.position.x +
            (geometry.edgeAcross ? across * steps[geometry.edgeAcross] * factor : 0),
        y: geometry.position.y + (geometry.edgeDown ? down * steps[geometry.edgeDown] * factor : 0),
    };
    resizeBetween(current.rect, geometry.anchor, pointer, geometry.movesAcross, geometry.movesDown);
    commit('nudge');
    reveal(handleGeometry(handle, transform.rectToDisplay(current.rect)).position);
    announce(describeRect());
}

function nudgeSelection(across, down, factor) {
    const steps = displaySteps();
    moveBy(current.rect, across * steps.across * factor, down * steps.down * factor);
    commit('nudge');
    const rect = current.transform.rectToDisplay(current.rect);
    reveal({x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2});
    announce(describeRect());
}

// Send a handle as far as it can go, which puts its edge or its two edges on
// the edge of the image.
function sendHandleToEdge(handle) {
    const {transform} = current;
    const geometry = handleGeometry(handle, transform.rectToDisplay(current.rect));
    const pointer = {
        x: geometry.edgeAcross === 'left' ? 0 : transform.displayWidth,
        y: geometry.edgeDown === 'top' ? 0 : transform.displayHeight,
    };
    resizeBetween(current.rect, geometry.anchor, pointer, geometry.movesAcross, geometry.movesDown);
    commit();
}

// Move the rectangle to the middle of the image, along either displayed
// axis or both. The edges that follow the block grid stay on it, so the
// result can be off the exact middle by part of a block.
function centreRectangle(across, down) {
    const {displayWidth, displayHeight} = current.transform;
    const rect = current.transform.rectToDisplay(current.rect);
    const toMiddle = (low, high, extent) => Math.round((extent - (high - low)) / 2) - low;
    moveBy(
        current.rect,
        across ? toMiddle(rect.left, rect.right, displayWidth) : 0,
        down ? toMiddle(rect.top, rect.bottom, displayHeight) : 0
    );
    commit();
    announce(describeRect());
}

element('centre-across').addEventListener('click', () => {
    if (ready()) {
        centreRectangle(true, false);
    }
});
element('centre-down').addEventListener('click', () => {
    if (ready()) {
        centreRectangle(false, true);
    }
});
element('centre-both').addEventListener('click', () => {
    if (ready()) {
        centreRectangle(true, true);
    }
});

// This function gives the rectangle that selects the whole image, or the
// largest part of it permitted by the chosen shape and by the snapping of all
// four edges.
function largestRectangle() {
    return selection.largestWithRatio(
        selection.wholePicture({...current.bounds, ratio: null}),
        current.bounds
    );
}

function selectWholePicture() {
    setRect(largestRectangle());
    commit();
    announce(describeRect());
}


// Pointer gestures on the stage

// This function reads the state of a drag from a pointer event. Shift, Alt and
// Ctrl change the effect of a drag, and they can be pressed and let go while
// the drag is under way.
const momentOf = (event, at) => ({
    at,
    shift: event.shiftKey,
    alt: event.altKey,
    ctrl: event.ctrlKey || event.metaKey,
});

function beginGesture(event) {
    const at = stagePoint(event);
    const startRect = current.rect;
    const displayed = current.transform.rectToDisplay(startRect);
    const handle = event.target.closest('.handle');
    const start = {
        startRect,
        at,
        last: momentOf(event, at),
        slide: {x: 0, y: 0},
        byTouch: event.pointerType === 'touch'
    };

    if (event.button === 1 || spaceHeld) {
        stage.classList.add('dragging-view');
        return {...start, kind: 'pan', x: view.x, y: view.y};
    }
    if (event.button !== 0) {
        return null;
    }

    // Two presses on the same thing, close together in time and place, are a
    // double press. On a handle it sends the handle to the edge of the
    // image. Inside the rectangle it selects the whole image.
    const pressed = handle ?? (selectionBox.contains(event.target) ? selectionBox : null);
    const previous = lastPress;
    lastPress = pressed ? {on: pressed, time: event.timeStamp, at} : null;
    if (pressed && previous && previous.on === pressed &&
        event.timeStamp - previous.time < DOUBLE_PRESS_TIME &&
        Math.hypot(at.x - previous.at.x, at.y - previous.at.y) < DOUBLE_PRESS_DISTANCE) {
        lastPress = null;
        if (handle) {
            sendHandleToEdge(handle);
        } else {
            selectWholePicture();
        }
        return null;
    }

    if (handle) {
        handle.focus({preventScroll: true});
        const geometry = handleGeometry(handle, displayed);
        const grabbed = toPicture(at);
        return {
            ...start,
            kind: 'resize',
            geometry,
            // This is where on the handle the pointer took hold, so that the edge
            // does not jump to the pointer when the drag starts.
            grip: {x: grabbed.x - geometry.position.x, y: grabbed.y - geometry.position.y},
        };
    }

    // A drag inside the rectangle moves it, with two exceptions where it draws
    // a new one. A rectangle that covers the whole image has nowhere to move,
    // and a first drag on a freshly opened image is meant to draw. And Ctrl
    // held at the press asks for a new rectangle anywhere, which is the way to
    // draw one inside the old one.
    const inside = selectionBox.contains(event.target) && !coversWholePicture(startRect);
    const asksToDraw = event.ctrlKey || event.metaKey;
    if (inside && !asksToDraw) {
        selectionBox.focus({preventScroll: true});
        return {...start, kind: 'move', grabbed: toPicture(at)};
    }
    // During a drag Ctrl switches off the pull toward the edges of the image.
    // A Ctrl that was pressed to ask for the drawing does not mean that, until
    // it has been let go once.
    return {
        ...start,
        kind: 'draw',
        anchor: toPicture(at),
        started: false,
        ctrlAskedToDraw: inside && asksToDraw
    };
}

// Pull a point onto an edge of the image when it is close to one, on the axes
// controlled by the drag.
function pullToPictureEdges(point, movesAcross, movesDown) {
    const {displayWidth, displayHeight} = current.transform;
    const reach = EDGE_PULL / view.scale;
    const pull = (value, extent) =>
        (Math.abs(value) < reach              ? 0 :
             Math.abs(value - extent) < reach ? extent :
                                                value);
    return {
        x: movesAcross ? pull(point.x, displayWidth) : point.x,
        y: movesDown ? pull(point.y, displayHeight) : point.y,
    };
}

// Bring the rectangle to where the gesture in progress puts it. This runs
// on every pointer move, and again whenever a modifier key changes or the
// view pans under a pointer that is holding still.
function applyGesture() {
    const {at, shift, alt, ctrl} = gesture.last;
    const {transform} = current;
    const pointer = toPicture(at);

    if (gesture.kind === 'pan') {
        view.x = gesture.x + at.x - gesture.at.x;
        view.y = gesture.y + at.y - gesture.at.y;
        view.fitted = false;
        settleView();
        render();
        return;
    }

    if (gesture.kind === 'move') {
        let across = pointer.x - gesture.grabbed.x;
        let down = pointer.y - gesture.grabbed.y;
        // Shift holds the move to its dominant axis.
        if (shift && Math.abs(across) > Math.abs(down)) {
            down = 0;
        } else if (shift) {
            across = 0;
        }
        moveBy(gesture.startRect, across, down);
        return;
    }

    // The rest is a resize from a handle or the drawing of a new rectangle.
    // Holding Space during either slides the whole rectangle, and the slide
    // offset records that movement. The offset is applied to the rectangle
    // from the start of the drag and to the fixed point of the drag.
    const slide = transform.vectorToStored(gesture.slide.x, gesture.slide.y);
    const base = {
        left: gesture.startRect.left + slide.x,
        right: gesture.startRect.right + slide.x,
        top: gesture.startRect.top + slide.y,
        bottom: gesture.startRect.bottom + slide.y,
    };
    const start = transform.rectToDisplay(base);

    let anchor;
    let target;
    let movesAcross = true;
    let movesDown = true;
    let shape = null;
    if (gesture.kind === 'draw') {
        if (!gesture.started &&
            Math.hypot(at.x - gesture.at.x, at.y - gesture.at.y) < DRAW_THRESHOLD) {
            return;
        }
        gesture.started = true;
        anchor = {x: gesture.anchor.x + gesture.slide.x, y: gesture.anchor.y + gesture.slide.y};
        target = pointer;
        if (shift) {
            shape = 1;
        }
    } else {
        const {geometry, grip} = gesture;
        movesAcross = geometry.movesAcross;
        movesDown = geometry.movesDown;
        target = {x: pointer.x - grip.x, y: pointer.y - grip.y};
        anchor = alt ?
            {x: (start.left + start.right) / 2, y: (start.top + start.bottom) / 2} :
            {x: geometry.anchor.x + gesture.slide.x, y: geometry.anchor.y + gesture.slide.y};
        if (shift) {
            shape = (start.right - start.left) / (start.bottom - start.top);
        }
    }
    if (!ctrl) {
        gesture.ctrlAskedToDraw = false;
    }
    if (!ctrl || gesture.ctrlAskedToDraw) {
        target = pullToPictureEdges(target, movesAcross, movesDown);
    }
    resizeBetween(base, anchor, target, movesAcross, movesDown, {fromCentre: alt, shape});
}

// Pan the view while a drag holds the pointer near an edge of the stage, so
// that a rectangle can be dragged beyond the part of the image that was in
// view at the start.
function panWhileDragging() {
    const dragging = gesture && ['resize', 'move', 'draw'].includes(gesture.kind);
    if (!dragging) {
        panLoopRunning = false;
        return;
    }
    const {at} = gesture.last;
    // The speed rises from nothing at the inside of the zone to full at the
    // edge of the stage and beyond.
    const push = (distance) => clamp((PAN_ZONE - distance) / PAN_ZONE, 0, 1) * PAN_SPEED;
    const beforeX = view.x;
    const beforeY = view.y;
    view.x += push(at.x) - push(stage.clientWidth - at.x);
    view.y += push(at.y) - push(stage.clientHeight - at.y);
    settleView();
    if (view.x !== beforeX || view.y !== beforeY) {
        view.fitted = false;
        applyGesture();
        render();
    }
    requestAnimationFrame(panWhileDragging);
}

function endGesture(restoreStart) {
    if (!gesture) {
        return;
    }
    const {kind, startRect, started, byTouch} = gesture;
    gesture = null;
    stage.classList.remove('dragging-view');
    if (restoreStart) {
        setRect(startRect);
        return;
    }
    if (kind === 'resize' || kind === 'move' || (kind === 'draw' && started)) {
        // The focus goes to the new rectangle so that the keys act on it. A
        // finger has no keys to follow up with, and would only get a focus ring.
        if (kind === 'draw' && !byTouch) {
            selectionBox.focus({preventScroll: true});
        }
        commit();
    }
}

// Two fingers on the stage zoom and pan together. The point of the image
// that was between the fingers at the start stays between them.
function beginPinch() {
    endGesture(true);
    const [first, second] = [...activePointers.values()];
    const middle = {x: (first.x + second.x) / 2, y: (first.y + second.y) / 2};
    gesture = {
        kind: 'pinch',
        startRect: current.rect,
        distance: Math.hypot(first.x - second.x, first.y - second.y) || 1,
        scale: view.scale,
        held: toPicture(middle),
    };
}

function continuePinch() {
    const [first, second] = [...activePointers.values()];
    const middle = {x: (first.x + second.x) / 2, y: (first.y + second.y) / 2};
    const distance = Math.hypot(first.x - second.x, first.y - second.y);
    view.scale = clamp(gesture.scale * distance / gesture.distance, smallestScale(), LARGEST_SCALE);
    view.x = middle.x - gesture.held.x * view.scale;
    view.y = middle.y - gesture.held.y * view.scale;
    view.fitted = false;
    settleView();
    render();
}

stage.addEventListener('pointerdown', (event) => {
    if (!ready()) {
        return;
    }
    activePointers.set(event.pointerId, stagePoint(event));
    stage.setPointerCapture(event.pointerId);
    // Preventing the default action stops the browser from selecting text or
    // starting its own drag. It also stops the press from moving the focus, so
    // a number field that is being edited is told to commit what was typed.
    event.preventDefault();
    if (!stage.contains(document.activeElement)) {
        document.activeElement?.blur();
    }
    hideTooltip();
    element('stage-problem').hidden = true;
    if (activePointers.size === 2) {
        beginPinch();
    } else if (activePointers.size === 1) {
        gesture = beginGesture(event);
    }
});

stage.addEventListener('pointermove', (event) => {
    if (!activePointers.has(event.pointerId) || !gesture) {
        return;
    }
    const at = stagePoint(event);
    activePointers.set(event.pointerId, at);
    if (gesture.kind === 'pinch') {
        continuePinch();
        return;
    }
    // A press that turns into a drag is not the first half of a double click.
    if (Math.hypot(at.x - gesture.at.x, at.y - gesture.at.y) >= DOUBLE_PRESS_DISTANCE) {
        lastPress = null;
    }
    const resizing = gesture.kind === 'resize' || (gesture.kind === 'draw' && gesture.started);
    if (spaceHeld && resizing) {
        gesture.slide.x += (at.x - gesture.last.at.x) / view.scale;
        gesture.slide.y += (at.y - gesture.last.at.y) / view.scale;
    }
    gesture.last = momentOf(event, at);
    applyGesture();
    if (!panLoopRunning) {
        panLoopRunning = true;
        requestAnimationFrame(panWhileDragging);
    }
});

function releasePointer(event, restoreStart) {
    if (!activePointers.delete(event.pointerId)) {
        return;
    }
    endGesture(restoreStart);
    showDrawKey(event);
}

// While Ctrl is held, a drag inside the rectangle draws a new one, so the
// pointer there becomes the same cross as in every other place where a drag
// draws. A drag in progress keeps its original pointer, since the key means
// something else by then.
//
// The key can go down or come up while another window has the keyboard, so
// the pointer is also set right whenever the mouse moves over the stage.
function showDrawKey(event) {
    if (!gesture) {
        stage.classList.toggle('draws-anywhere', event.ctrlKey || event.metaKey);
    }
}

stage.addEventListener('pointermove', showDrawKey);
stage.addEventListener('pointerenter', showDrawKey);
window.addEventListener('keydown', showDrawKey);
window.addEventListener('keyup', showDrawKey);
window.addEventListener('blur', () => stage.classList.remove('draws-anywhere'));

stage.addEventListener('pointerup', (event) => releasePointer(event, false));
stage.addEventListener('pointercancel', (event) => releasePointer(event, true));

stage.addEventListener('wheel', (event) => {
    if (!ready()) {
        return;
    }
    event.preventDefault();
    const at = stagePoint(event);
    // A pinch on a trackpad arrives as a wheel event with the control key set
    // and small deltas. Line based deltas come from mice with coarse wheels.
    const delta = event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
    const rate = event.ctrlKey ? 0.012 : 0.0018;
    zoomAbout(view.scale * Math.exp(-delta * rate), at.x, at.y);
}, {passive: false});

new ResizeObserver(() => {
    if (!ready()) {
        return;
    }
    if (view.fitted) {
        fitView();
    } else {
        settleView();
        render();
    }
}).observe(stage);

element('zoom-in').addEventListener('click', () => zoomBy(1.5));
element('zoom-out').addEventListener('click', () => zoomBy(1 / 1.5));
element('zoom-fit').addEventListener('click', fitView);
element('zoom-actual').addEventListener('click', () => zoomBy(1 / view.scale));
element('zoom-rectangle').addEventListener('click', () => {
    if (ready()) {
        zoomToRectangle();
    }
});


// Keys

const ARROWS = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1]
};
const MODIFIER_KEYS = ['Shift', 'Alt', 'Control', 'Meta'];

const isTextEntry = (target) => target.matches('input, select, textarea');

function setPanMode(active) {
    spaceHeld = active;
    stage.classList.toggle('panning', active && !gesture);
}

// These are the keys that act on a drag in progress. Modifier keys take
// effect at once, without waiting for the pointer to move again.
function onKeyDuringGesture(event, pressed) {
    if (event.key === 'Escape' && pressed) {
        endGesture(true);
    } else if (event.key === ' ') {
        spaceHeld = pressed;
        event.preventDefault();
    } else if (MODIFIER_KEYS.includes(event.key) && gesture.last) {
        gesture.last.shift = event.shiftKey;
        gesture.last.alt = event.altKey;
        gesture.last.ctrl = event.ctrlKey || event.metaKey;
        // Alt on its own opens the menu of the browser on some systems.
        event.preventDefault();
        applyGesture();
    }
}

// Keys with a single character act only while the focus is on the stage, so
// that they cannot fire by accident from elsewhere on the page.
function onStageKey(event) {
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const arrow = ARROWS[key];
    const handle = event.target.closest('.handle');

    if (arrow && !command && !event.altKey) {
        const factor = event.shiftKey ? 10 : 1;
        if (handle) {
            nudgeHandle(handle, arrow[0], arrow[1], factor);
        } else {
            nudgeSelection(arrow[0], arrow[1], factor);
        }
    } else if (key === 'Enter') {
        cropAndSave();
    } else if (key === 'Escape') {
        selectWholePicture();
    } else if (key === ' ') {
        setPanMode(true);
    } else if (command && key === 'a') {
        selectWholePicture();
    } else if (command || event.altKey) {
        return;
    } else if (current.batch && (key === 'PageUp' || key === ',')) {
        stepMember(-1);
    } else if (current.batch && (key === 'PageDown' || key === '.')) {
        stepMember(1);
    } else if (key === 'x') {
        if (!shapeTurn.disabled) {
            shapeTurn.click();
        }
    } else if (key === 'o') {
        const next = (guidesSelect.selectedIndex + 1) % guidesSelect.options.length;
        guidesSelect.selectedIndex = next;
        guidesSelect.dispatchEvent(new Event('change'));
        announce(`Guides, ${guidesSelect.options[next].textContent}`);
    } else if (key === '+' || key === '=') {
        zoomBy(1.25);
    } else if (key === '-') {
        zoomBy(1 / 1.25);
    } else if (key === '0') {
        fitView();
    } else if (key === '1') {
        zoomBy(1 / view.scale);
    } else if (key === '2') {
        zoomToRectangle();
    } else if (key === 'c') {
        centreRectangle(true, true);
    } else {
        return;
    }
    event.preventDefault();
}

window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        hideTooltip();
    }
    if (event.key === 'F1') {
        openHelp();
        event.preventDefault();
        return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'o' &&
        !helpDialog.open) {
        fileInput.click();
        event.preventDefault();
        return;
    }
    if (!ready() || helpDialog.open) {
        return;
    }
    if (gesture) {
        onKeyDuringGesture(event, true);
        return;
    }
    const command = event.ctrlKey || event.metaKey;
    if (command && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 's') {
            // The key that saves in every other program saves the crop here, in
            // place of the browser offering to save the page.
            cropAndSave();
            event.preventDefault();
            return;
        }
        if ((key === 'z' || key === 'y') && !isTextEntry(event.target)) {
            if (key === 'y' || event.shiftKey) {
                redo();
            } else {
                undo();
            }
            event.preventDefault();
            return;
        }
    }
    if (stage.contains(event.target)) {
        onStageKey(event);
    }
    // Space also pans when nothing has the focus, which is the state of the
    // page right after a file is opened. Escape selects the whole image
    // then too.
    else if (event.key === ' ' && event.target === document.body) {
        setPanMode(true);
        event.preventDefault();
    } else if (event.key === 'Escape' && event.target === document.body) {
        selectWholePicture();
    }
});

window.addEventListener('keyup', (event) => {
    if (gesture && ready()) {
        onKeyDuringGesture(event, false);
    }
    if (event.key === ' ') {
        setPanMode(false);
    }
});

window.addEventListener('blur', () => setPanMode(false));


// The number fields

function fieldNumber(field, fallback) {
    const value = Number.parseFloat(field.value);
    return Number.isFinite(value) ? value : fallback;
}

// Left and top move the rectangle. Width and height give it an exact size. The
// typed value is then replaced by the actual position or size of the
// rectangle.
function applyField(name) {
    if (!ready()) {
        return;
    }
    const {transform, bounds} = current;
    const rect = transform.rectToDisplay(current.rect);
    const typed = fieldNumber(fields[name], null);
    if (typed === null) {
        render();
    } else if (name === 'left') {
        moveBy(current.rect, typed - rect.left, 0);
    } else if (name === 'top') {
        moveBy(current.rect, 0, typed - rect.top);
    } else {
        // An image that is displayed on its side has its width stored as its
        // height.
        const storedWidth = (name === 'width') !== transform.swapsAxes;
        setRect(selection.resize(
            current.rect,
            storedWidth ? typed : null,
            storedWidth ? null : typed,
            bounds
        ));
    }
    commit();
    const placed = transform.rectToDisplay(current.rect);
    reveal({x: (placed.left + placed.right) / 2, y: (placed.top + placed.bottom) / 2});
}

for (const [name, field] of Object.entries(fields)) {
    // A field with typed input is left alone until the value is committed, so
    // that redrawing does not overwrite half a number.
    field.addEventListener('input', () => {
        field.dataset.typing = 'true';
    });
    field.addEventListener('change', () => {
        field.dataset.typing = 'false';
        applyField(name);
    });
    field.addEventListener('keydown', (event) => {
        // The arrow keys move an edge by its own grid step, and the built in
        // stepping of a number field cannot express such a step.
        const direction = {ArrowUp: 1, ArrowDown: -1}[event.key];
        if (!direction || !ready()) {
            return;
        }
        event.preventDefault();
        const factor = event.shiftKey ? 10 : 1;
        const farHandle = (x, y) =>
            selectionBox.querySelector(`.handle[data-x="${x}"][data-y="${y}"]`);
        field.dataset.typing = 'false';
        if (name === 'left') {
            nudgeSelection(direction, 0, factor);
        }
        if (name === 'top') {
            nudgeSelection(0, direction, factor);
        }
        if (name === 'width') {
            nudgeHandle(farHandle('1', '0.5'), direction, 0, factor);
        }
        if (name === 'height') {
            nudgeHandle(farHandle('0.5', '1'), 0, direction, factor);
        }
    });
}


// Shape and snapping

const shapeKey = () => `${shapeSelect.value}${shapeIsTurned() ? ' turned' : ''}`;

function chosenRatio() {
    const {transform} = current;
    let ratio;
    if (shapeSelect.value === 'free') {
        return null;
    }
    if (shapeSelect.value === 'current') {
        ratio = current.lockedRatio;
    } else if (shapeSelect.value === 'original') {
        ratio = transform.displayWidth / transform.displayHeight;
    } else {
        const [across, down] = shapeSelect.value.split(':').map(Number);
        ratio = across / down;
    }
    if (shapeIsTurned()) {
        ratio = 1 / ratio;
    }
    // The rectangle is kept in the stored frame, where an image that is
    // displayed on its side has its axes exchanged.
    return transform.swapsAxes ? 1 / ratio : ratio;
}

// Give the rectangle the shape currently selected in the controls. A setting
// that was in use since the user last placed the rectangle gets its rectangle
// back. A new setting is derived from the current rectangle, by turning it on
// its side when the turn button caused the change and by fitting the shape
// inside it otherwise.
function applyShape(turning) {
    if (!ready()) {
        return;
    }
    shapeTurn.disabled = shapeSelect.value === 'free' || shapeSelect.value === '1:1';
    shapeMemory.set(shapeInUse, current.rect);
    shapeInUse = shapeKey();
    current.bounds.ratio = chosenRatio();
    current.rect = shapeMemory.get(shapeInUse) ??
        (turning ? selection.turned(current.rect, current.bounds) :
                   selection.largestWithRatio(current.rect, current.bounds));
    render();
    commit();
    announce(describeRect());
}

shapeSelect.addEventListener('change', () => {
    if (!ready()) {
        return;
    }
    if (shapeSelect.value === 'current') {
        // Locking takes the current proportions of the rectangle, whatever the
        // previous lock was.
        const rect = current.transform.rectToDisplay(current.rect);
        current.lockedRatio = (rect.right - rect.left) / (rect.bottom - rect.top);
        shapeTurn.setAttribute('aria-pressed', 'false');
        shapeMemory.delete('current');
        shapeMemory.delete('current turned');
    }
    applyShape(false);
});

shapeTurn.addEventListener('click', () => {
    shapeTurn.setAttribute('aria-pressed', String(!shapeIsTurned()));
    applyShape(true);
});

wholeBlocks.addEventListener('change', () => {
    if (!ready()) {
        return;
    }
    current.bounds.wholeBlocks = wholeBlocks.checked;
    setRect(selection.conform(current.rect, current.bounds));
    render();
    commit();
});

element('select-all').addEventListener('click', () => {
    if (ready()) {
        selectWholePicture();
    }
});


// Crop presets

const PRESETS_KEY = 'jpegcrop.presets';

let savedPresets = presets.parse(recall(PRESETS_KEY));
// These are the presets that suit the open image, in the order of the list on
// the page.
let shownPresets = [];
// These are the most recently deleted presets, kept for the Undo buttons to
// bring back.
let deletedPresets = [];

const displaySize = () =>
    ({width: current.transform.displayWidth, height: current.transform.displayHeight});

// This function gives the current rectangle as a preset without a name.
function rectAsPreset() {
    return {name: '', ...displaySize(), ...current.transform.rectToDisplay(current.rect)};
}

// This function says where a preset puts the rectangle on the open image, in
// the stored frame and on the block grid.
function placementOf(preset) {
    const rect = presets.placeOn(preset, displaySize());
    return selection.conform(
        current.transform.rectToStored(rect),
        {...current.bounds, ratio: null}
    );
}

const sameRect = (a, b) =>
    a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;

function showPresetStatus(text, canUndo = false) {
    element('preset-status').textContent = text;
    presetUndo.hidden = !canUndo;
}

// Fill the list with the presets that suit the open image.
function showPresets() {
    shownPresets = presets.presetsFor(savedPresets, displaySize());
    const first = document.createElement('option');
    first.value = '';
    first.textContent = shownPresets.length > 0 ? 'Choose a preset' : 'None for this shape';
    presetSelect.replaceChildren(first, ...shownPresets.map((preset, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = preset.name;
        return option;
    }));
    presetSelect.disabled = shownPresets.length === 0;
    showPresetInPlace();
}

// Make the list show the preset whose rectangle is in place, if there is
// one. This runs whenever the rectangle is drawn, so the list is right after
// a drag, an undo or anything else.
function showPresetInPlace() {
    const inPlace = shownPresets.findIndex((preset) => sameRect(placementOf(preset), current.rect));
    presetSelect.value = inPlace < 0 ? '' : String(inPlace);
    presetDelete.setAttribute('aria-disabled', String(inPlace < 0));
}

// Put the rectangle where a preset or a link asks for it. Any locked shape is
// released, because the rectangle comes with a shape of its own.
function placeRectangle(preset) {
    shapeSelect.value = 'free';
    shapeTurn.setAttribute('aria-pressed', 'false');
    shapeTurn.disabled = true;
    shapeMemory.clear();
    shapeInUse = 'free';
    current.bounds.ratio = null;
    current.rect = placementOf(preset);
    render();
    commit();
}

function storePresets() {
    const kept = remember(PRESETS_KEY, presets.serialize(savedPresets));
    if (ready()) {
        showPresets();
    }
    showAllPresets();
    return kept;
}

// Delete some presets and say so, in the side panel and in the help, each
// with a button that brings them back.
function deletePresets(doomed) {
    if (doomed.length === 0) {
        return;
    }
    savedPresets = savedPresets.filter((preset) => !doomed.includes(preset));
    deletedPresets = doomed;
    storePresets();
    const text =
        doomed.length === 1 ? `Deleted ${doomed[0].name}.` : `Deleted ${doomed.length} presets.`;
    showPresetStatus(text, true);
    showAllPresetsStatus(text, true);
}

function bringBackPresets() {
    if (deletedPresets.length === 0) {
        return;
    }
    for (const preset of deletedPresets) {
        savedPresets = presets.withPreset(savedPresets, preset);
    }
    storePresets();
    const text = deletedPresets.length === 1 ? `Brought back ${deletedPresets[0].name}.` :
                                               `Brought back ${deletedPresets.length} presets.`;
    deletedPresets = [];
    showPresetStatus(text);
    showAllPresetsStatus(text);
}

presetSelect.addEventListener('change', () => {
    const preset = shownPresets[Number(presetSelect.value)];
    if (!ready() || presetSelect.value === '' || !preset) {
        return;
    }
    placeRectangle(preset);
    const {width, height} = preset;
    showPresetStatus(
        presets.isScaledFor(preset, displaySize()) ? `Scaled from ${width} × ${height} px.` : ''
    );
    announce(`${preset.name}. ${describeRect()}`);
});

// Saving asks for a name in a line of its own. The name of the preset in
// place is offered, which makes changing a preset a matter of moving the
// rectangle and saving again.
function showPresetForm(open) {
    presetForm.hidden = !open;
    presetSave.setAttribute('aria-expanded', String(open));
    if (!open) {
        return;
    }
    const inPlace = shownPresets[Number(presetSelect.value)];
    const rect = current.transform.rectToDisplay(current.rect);
    presetName.value = presetSelect.value !== '' && inPlace ?
        inPlace.name :
        `${rect.right - rect.left} × ${rect.bottom - rect.top}`;
    showPresetConfirm();
    presetName.focus();
    presetName.select();
}

// The button says whether saving adds a preset or replaces one.
function showPresetConfirm() {
    const named = {...rectAsPreset(), name: presetName.value.trim()};
    const replaces = savedPresets.some((preset) => presets.isSamePreset(preset, named));
    element('preset-confirm').textContent = replaces ? 'Replace' : 'Save';
}

presetSave.addEventListener('click', () => {
    if (ready()) {
        showPresetForm(presetForm.hidden);
    }
});
presetName.addEventListener('input', showPresetConfirm);
presetName.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') {
        return;
    }
    showPresetForm(false);
    presetSave.focus();
    event.preventDefault();
});
element('preset-cancel').addEventListener('click', () => {
    showPresetForm(false);
    presetSave.focus();
});

presetForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = presetName.value.trim();
    if (!ready() || name === '') {
        return;
    }
    const preset = {...rectAsPreset(), name};
    const replaces = savedPresets.some((other) => presets.isSamePreset(other, preset));
    savedPresets = presets.withPreset(savedPresets, preset);
    const kept = storePresets();
    showPresetForm(false);
    presetSave.focus();
    showPresetStatus(
        `${replaces ? 'Replaced' : 'Saved'} ${name}.` +
        (kept ?
             '' :
             ' This browser does not let the page store it, so it lasts until the page is closed.')
    );
});

// The Delete button is marked as disabled and stays in the tab order,
// because a button that is disabled while it has the focus drops the focus.
presetDelete.addEventListener('click', () => {
    const preset = shownPresets[Number(presetSelect.value)];
    if (!ready() || presetSelect.value === '' || !preset) {
        return;
    }
    deletePresets([preset]);
    presetUndo.focus();
});

presetUndo.addEventListener('click', () => {
    bringBackPresets();
    presetSave.focus();
});

// Another tab of the page may save or delete presets too.
window.addEventListener('storage', (event) => {
    if (event.key !== PRESETS_KEY) {
        return;
    }
    savedPresets = presets.parse(event.newValue);
    if (ready()) {
        showPresets();
    }
    showAllPresets();
});


// Every preset, in the help

// The side panel lists the presets that suit the open image. The help
// lists all of them, whatever their shape, which is the place to look
// through them and to delete them without an image of each shape at hand.
const allPresetsUndo = element('all-presets-undo');
const allPresetsDelete = element('all-presets-delete');

function showAllPresetsStatus(text, canUndo = false) {
    element('all-presets-status').textContent = text;
    allPresetsUndo.hidden = !canUndo;
}

function showAllPresets() {
    // Wide images come first, and presets for one size stay together.
    const ordered = [...savedPresets].sort(
        (a, b) => b.width / b.height - a.width / a.height || b.width - a.width ||
            a.name.localeCompare(b.name, undefined, {numeric: true})
    );
    const count = ordered.length;
    element('all-presets-count').textContent = count === 0 ?
        'No presets are stored in this browser.' :
        count === 1 ? 'One preset is stored in this browser.' :
                      `${count} presets are stored in this browser.`;
    allPresetsDelete.hidden = count === 0;

    element('all-presets-list').replaceChildren(...ordered.map((preset) => {
        const item = document.createElement('li');
        const name = document.createElement('span');
        const facts = document.createElement('small');
        const remove = document.createElement('button');
        const {width, height, left, top, right, bottom} = preset;
        name.textContent = preset.name;
        facts.textContent =
            `${right - left} × ${bottom - top} px of ${width} × ${height}, from ${left}, ${top}`;
        remove.type = 'button';
        remove.className = 'quiet small';
        remove.textContent = 'Delete';
        remove.setAttribute('aria-label', `Delete the preset ${preset.name}`);
        remove.addEventListener('click', () => {
            deletePresets([preset]);
            allPresetsUndo.focus();
        });
        item.append(name, facts, remove);
        return item;
    }));
}

allPresetsDelete.addEventListener('click', () => {
    deletePresets([...savedPresets]);
    allPresetsUndo.focus();
});

allPresetsUndo.addEventListener('click', () => {
    bringBackPresets();
    // The button hides itself, so the focus moves to one that stays.
    allPresetsDelete.focus();
});

showAllPresets();


// A rectangle in the address of the page

// A link can hold a rectangle after the number sign, in the form described in
// presets.js. Every image opened from such a link gets the rectangle, when it
// suits the image. When it does not, this function returns a remark for the
// user, and otherwise it returns null.
function applyAddressCrop() {
    const wanted = presets.fromFragment(location.hash);
    if (wanted === null) {
        return null;
    }
    if (!presets.suits(wanted, displaySize())) {
        return wanted.width === null ?
            'The crop in the address of this page does not fit inside this image, so it was left out.' :
            'The crop in the address of this page is for an image of another shape, so it was left out.';
    }
    placeRectangle(wanted);
    return null;
}

// Put the current rectangle in the address of the page and copy the address.
// The address changes in place, without a new history entry.
element('preset-link').addEventListener('click', async () => {
    if (!ready()) {
        return;
    }
    window.history.replaceState(window.history.state, '', `#${presets.toFragment(rectAsPreset())}`);
    try {
        await navigator.clipboard.writeText(location.href);
        showPresetStatus('Link copied. An image opened from it gets this rectangle.');
    } catch {
        showPresetStatus(
            'The address of this page now holds this rectangle. An image opened from it gets the same.'
        );
    }
});

// An address that is typed or followed by hand changes the rectangle of the
// open image too.
window.addEventListener('hashchange', () => {
    markNewAddress();
    if (ready()) {
        showOpenProblem(applyAddressCrop());
    }
});


// The back and forward buttons

// Every image or batch that is opened gets an entry in the history of the
// browser, so the back and forward buttons step through what was opened
// during a visit, and back from the first image leads to the welcome
// screen. The help is an entry too, which lets the back button of a phone
// close it.
//
// A history entry holds an id, and this table maps each id to the data needed
// to show its image again. The browser keeps history entries when the page is
// loaded again and the table starts out empty, so ids begin with a part that
// differs from one load to the next. An unknown id leads to the welcome
// screen.
const visit = Math.random().toString(36).slice(2);
let lastEntry = 0;
const entries = new Map();

// The page gives a state to each history entry on its first visit there,
// starting with the entry of the welcome screen. An entry without a state must
// therefore be new, and such entries come from a change to the part of the
// address after the number sign. The page marks a new entry with the open
// image, so that the entry stands for the same image when the browser returns
// to it.
function markNewAddress() {
    if (window.history.state !== null) {
        return;
    }
    const state = {entry: current?.entry ?? null};
    if (helpDialog.open) {
        state.help = true;
    }
    window.history.replaceState(state, '');
}

markNewAddress();

// Give the image that was just opened its history entry.
function enterHistory() {
    current.entry = `${visit}.${++lastEntry}`;
    entries.set(current.entry, {
        file: current.batch ? null : current.file,
        members: current.batch ? current.batch.members : null,
        kept: null,
    });
    window.history.pushState({entry: current.entry}, '');
}

// Keep the rectangle and the choices of the open image with its entry, ready
// for its next showing.
function keepForReturn() {
    const entry = current ? entries.get(current.entry) : undefined;
    if (!entry || !ready()) {
        return;
    }
    entry.kept = {
        bounds: {...current.bounds},
        state: snapshot(),
        past: undoSteps.past,
        future: undoSteps.future,
        dropKinds: current.dropKinds,
        thumbnails: thumbnailsSelect.value,
        trailing: trailingSelect.value,
        shown: current.batch ? current.batch.shown : 0,
    };
}

// Restore the kept rectangle and choices to an image that came back. A file
// can change on disk between two showings, and a rectangle made for another
// size or block grid is dropped.
function resumeFromHistory() {
    const {kept} = entries.get(current.entry);
    const {bounds} = current;
    if (kept === null) {
        return;
    }
    const alike =
        ['width', 'height', 'gridX', 'gridY'].every((key) => kept.bounds[key] === bounds[key]);
    if (!alike) {
        return;
    }
    current.dropKinds = kept.dropKinds;
    thumbnailsSelect.value = kept.thumbnails;
    trailingSelect.value = kept.trailing;
    undoSteps.past = kept.past;
    undoSteps.future = kept.future;
    undoSteps.now = kept.state;
    restore(kept.state);
    if (current.batch) {
        showMember(kept.shown);
    }
}

// Show the image or the screen behind the history entry with the given id.
function returnTo(id) {
    const entry = entries.get(id);
    lastAttempt++;
    pending = null;
    showOpening(null);
    keepForReturn();
    if (!entry) {
        const left = current ? current.file.name : null;
        closeCurrent();
        showWelcome();
        showOpenProblem(null);
        // The back button or a swipe from the edge of a phone screen can lead
        // here by accident. One step forward shows the image again as it was.
        if (left !== null) {
            returnButton.textContent = `Return to ${left}`;
            returnButton.hidden = false;
        }
    } else if (entry.members) {
        showOpenProblem(null);
        beginBatch(entry.members, null, id);
    } else {
        openFile(entry.file, null, id);
    }
}

returnButton.addEventListener('click', () => window.history.forward());

function openHelp() {
    if (helpDialog.open) {
        return;
    }
    helpDialog.showModal();
    window.history.pushState({entry: current?.entry ?? null, help: true}, '');
}

// Closing the help by its button or the Escape key steps back over its
// history entry. When the back button closed it, the browser is past that
// entry already.
helpDialog.addEventListener('close', () => {
    if (window.history.state?.help) {
        window.history.back();
    }
});

window.addEventListener('popstate', (event) => {
    // The browser reports a new address under the same event as a step
    // through the history. Nothing was stepped to in that case.
    if (event.state === null) {
        markNewAddress();
        return;
    }
    const wantsHelp = Boolean(event.state.help);
    const id = event.state.entry ?? null;

    if (wantsHelp && !helpDialog.open) {
        helpDialog.showModal();
    }
    if (!wantsHelp && helpDialog.open) {
        helpDialog.close();
    }

    if (id !== (current?.entry ?? null)) {
        returnTo(id);
    } else if (pending !== null && pending.entry !== null) {
        // The browser has returned to the entry of the image on show while a
        // different image, requested by an earlier step, is still being read.
        // The pending image is dropped.
        pending = null;
        showOpening(null);
    }
});


// Cropping

// Show whether a crop is under way, together with its progress when that is
// given. The button to stop appears while a batch is being cropped.
function setCropping(active, progress = 'Cropping') {
    cropping = active;
    cropButton.disabled = active;
    cropButton.classList.toggle('working', active);
    const count = current?.batch?.members.length;
    const idle = count ? `Crop and save ${count} files` : 'Crop and save';
    cropButton.textContent = active ? progress : idle;
    const stopHadFocus = document.activeElement === stopButton;
    stopButton.hidden = !active || batchRun === null;
    stopButton.textContent = batchRun?.stopped ? 'Stopping' : 'Stop';
    if (stopHadFocus && stopButton.hidden) {
        cropButton.focus();
    }
}

// This function gives the crop job for the rectangle and the choices as they
// are now.
function cropJob() {
    const {left, top, right, bottom} = current.rect;
    return {
        type: 'crop',
        rectangle: {left, top, width: right - left, height: bottom - top},
        options: {
            dropKinds: [...current.dropKinds],
            thumbnails: thumbnailsSelect.value,
            trailing: trailingSelect.value,
            optimize: optimizeBox.checked,
        },
    };
}

function cropAndSave() {
    if (!ready() || cropping) {
        return;
    }
    element('crop-problem').hidden = true;
    if (current.batch) {
        cropBatch();
        return;
    }
    setCropping(true);
    showSaved(null);
    worker.postMessage({...cropJob(), token: current.token});
}

cropButton.addEventListener('click', cropAndSave);

function croppedName(name) {
    // A name can come from another app, and a slash in it would read as a
    // folder inside an archive.
    const plain = name.replace(/[\\/]/g, '_');
    const dot = plain.lastIndexOf('.');
    return dot > 0 ? `${plain.slice(0, dot)}-cropped${plain.slice(dot)}` : `${plain}-cropped.jpg`;
}

// Many file systems treat two names as one file when they differ only in
// case or in how an accented letter is composed.
const nameKey = (name) => name.normalize('NFC').toLowerCase();

// Return the name, with a number added if the name is already taken, and
// record the result as taken.
function freeName(name, taken) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let count = 2; taken.has(nameKey(candidate)); count++) {
        candidate = `${stem}-${count}${extension}`;
    }
    taken.add(nameKey(candidate));
    return candidate;
}

// Show the saved result along with any remarks for the user. The result is
// null, which clears the line, or holds a sentence as text, or holds the
// address, name and details of a file, which gives a link that saves the file
// again.
function showSaved(result, warnings = []) {
    const saved = element('saved');
    const list = element('crop-warnings');
    saved.hidden = result === null;
    list.hidden = warnings.length === 0;
    list.replaceChildren(...warnings.map((text) => {
        const line = document.createElement('p');
        line.textContent = text;
        return line;
    }));
    if (result === null) {
        return;
    }
    if (!result.url) {
        saved.textContent = result.text;
        return;
    }
    const link = document.createElement('a');
    link.href = result.url;
    link.download = result.name;
    link.textContent = result.name;
    saved.replaceChildren('Saved ', link, `, ${result.details}.`);
}

// Give a saved file an address for a link.
function keepUrl(blob) {
    const url = URL.createObjectURL(blob);
    savedUrls.push(url);
    return url;
}

// Let go of the files of the previous save. The links to them stop working,
// which is fine, because the line that showed them is replaced by the save
// that follows.
function releaseSaved() {
    for (const url of savedUrls) {
        URL.revokeObjectURL(url);
    }
    savedUrls = [];
}

// Hand a file to the browser to save, as a click on a download link does.
function startDownload(url, name) {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
}

// This function gives the remarks for the user about a finished crop.
function cropRemarks(reply) {
    const remarks = [...reply.warnings];
    if (!reply.scanLayoutCopied) {
        remarks.push(
            'The scan layout of the original could not be reused, so a standard one was written. ' +
            'The pixels are the same.'
        );
    }
    return remarks;
}

const failureText = (reply) =>
    (reply.fromLibrary ? `libjpeg-turbo reported “${reply.message}”.` : reply.message);

function onCropped(message) {
    setCropping(false);
    const blob = new Blob([message.bytes], {type: 'image/jpeg'});
    releaseSaved();
    const url = keepUrl(blob);
    const name = croppedName(current.file.name);
    startDownload(url, name);
    showSaved({url, name, details: formatBytes(blob.size)}, cropRemarks(message));
}


// Cropping a batch

const ARCHIVE_NAME = 'cropped-images.zip';

async function writeInto(folder, name, blob) {
    try {
        const handle = await folder.getFileHandle(name, {create: true});
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
    } catch (error) {
        // Creating the file comes first, so a failed write can leave an empty
        // file behind.
        await folder.removeEntry(name).catch(() => {});
        throw error;
    }
}

// Ask for the destination folder of a batch and collect the names already in
// it, so that nothing gets overwritten. The result is null when the user
// closes the dialog without choosing.
async function chooseFolder(taken) {
    try {
        const folder = await window.showDirectoryPicker({id: 'cropped', mode: 'readwrite'});
        for await (const name of folder.keys()) {
            taken.add(nameKey(name));
        }
        return folder;
    } catch (error) {
        if (error.name !== 'AbortError') {
            const problem = element('crop-problem');
            problem.hidden = false;
            problem.textContent = `The folder could not be opened. ${error.message}`;
        }
        return null;
    }
}

// Crop every file of the batch, one after another, with the rectangle and the
// choices taken at the start, and save the results to the destination chosen
// by the user. A file that fails is reported at the end and the rest still go
// through.
async function cropBatch() {
    const {members} = current.batch;
    const destination = saveAsSelect.value;
    const job = cropJob();
    job.options.checksum = destination === 'zip';
    const run = {stopped: false};
    const taken = new Set();
    let folder = null;

    // The button keeps its label while the folder is chosen, and is disabled
    // so that a second run cannot start.
    batchRun = run;
    setCropping(true, cropButton.textContent);
    stopButton.hidden = true;
    if (destination === 'folder') {
        folder = await chooseFolder(taken);
        if (batchRun !== run) {
            return;
        }
        if (folder === null) {
            batchRun = null;
            setCropping(false);
            return;
        }
    }
    releaseSaved();
    showSaved(null);
    announce(`Cropping ${members.length} files`);

    const entries = [];
    // These are the problems and remarks, each with the names of the files
    // concerned.
    const failures = new Map();
    const remarks = new Map();
    const add = (list, text, name) => list.set(text, [...(list.get(text) ?? []), name]);
    let savedCount = 0;

    for (const [index, member] of members.entries()) {
        if (run.stopped) {
            break;
        }
        const sourceName = member.file.name;
        setCropping(true, `Cropping ${index + 1} of ${members.length}`);
        const reply = await ask({...job, file: member.file});
        // Opening something else ends the run, and its results are dropped.
        if (batchRun !== run) {
            return;
        }
        if (reply.type === 'failed') {
            add(failures, `could not be cropped. ${failureText(reply)}`, sourceName);
            continue;
        }
        for (const text of cropRemarks(reply)) {
            add(remarks, text, sourceName);
        }
        if (reply.damage.length > 0) {
            add(remarks,
                `The file looks damaged. While reading it, libjpeg-turbo reported “${
                    reply.damage.join('” and “')}”. ` +
                    'The crop contains the part that could be read.',
                sourceName);
        }

        const name = freeName(croppedName(sourceName), taken);
        const blob = new Blob([reply.bytes], {type: 'image/jpeg'});
        if (destination === 'folder') {
            const problem = await writeInto(folder, name, blob).then(() => null, (error) => error);
            if (batchRun !== run) {
                return;
            }
            if (problem) {
                add(failures, `could not be written to the folder. ${problem.message}`, sourceName);
                continue;
            }
        } else if (destination === 'separate') {
            startDownload(keepUrl(blob), name);
        } else {
            entries.push({name, data: blob, checksum: reply.checksum});
        }
        savedCount++;
    }

    batchRun = null;
    setCropping(false);

    const lines = [
        ...[...failures].map(([problem, names]) => `${listOfNames(names)} ${problem}`),
        ...[...remarks].map(
            ([text, names]) => `${text} This applies to ${
                names.length === members.length ? 'every file' : listOfNames(names)}.`
        ),
    ];
    const share = savedCount === members.length ? `${savedCount} files` :
                                                  `${savedCount} of ${members.length} files`;
    // An archive of part of the batch would pass for the whole, so a run that
    // was stopped saves none.
    if (savedCount === 0 || (run.stopped && destination === 'zip')) {
        showSaved(
            {text: run.stopped ? 'Stopped. Nothing was saved.' : 'Nothing was saved.'},
            lines
        );
    } else if (destination === 'zip') {
        const archive = buildZip(entries);
        const url = keepUrl(archive);
        startDownload(url, ARCHIVE_NAME);
        showSaved(
            {url, name: ARCHIVE_NAME, details: `${share}, ${formatBytes(archive.size)}`},
            lines
        );
    } else {
        const where = destination === 'folder' ? ` to ${folder.name}` : '';
        showSaved({text: `${run.stopped ? 'Stopped. ' : ''}Saved ${share}${where}.`}, lines);
    }
}

// The button stays enabled after it has been pressed, because a button that
// is disabled while it has the focus drops the focus, and a keyboard user
// would have to find the way back.
stopButton.addEventListener('click', () => {
    if (!batchRun) {
        return;
    }
    batchRun.stopped = true;
    stopButton.textContent = 'Stopping';
});


// Talking to the worker

// A job whose reply is awaited goes out with an id of its own, and the reply
// that repeats the id settles it. A failure settles it too, as a reply of
// the type failed.
let lastRequest = 0;
const requests = new Map();

function ask(job) {
    return new Promise((resolve) => {
        const id = ++lastRequest;
        requests.set(id, resolve);
        worker.postMessage({...job, id});
    });
}

function onFailed(message) {
    if (message.during === 'open') {
        // A file that failed before its header was read never replaced the open
        // one. A file that failed later, while the rest of it was read, did, and
        // then there is nothing left to show.
        showOpening(null);
        if (pending && message.token === pending.token) {
            // The back or forward button asked for an image that no longer
            // opens. The image that was showing belongs to another place in the
            // history, so it goes too.
            const returning = pending.entry !== null;
            pending = null;
            if (returning) {
                closeCurrent();
                showWelcome();
            }
        } else {
            closeCurrent();
            showWelcome();
        }
        showOpenProblem(
            message.fromLibrary ?
                `That file could not be read. libjpeg-turbo reported “${message.message}”.` :
                message.message
        );
    } else if (message.during === 'crop') {
        setCropping(false);
        const problem = element('crop-problem');
        problem.hidden = false;
        problem.textContent = message.fromLibrary ?
            `The crop failed. libjpeg-turbo reported “${message.message}”.` :
            `The crop failed. ${message.message}`;
    } else if (message.during === 'preview') {
        showStageNote(
            'There is no preview for this file. You can still set the crop with the number fields.'
        );
    }
}

worker.addEventListener('message', (event) => {
    const message = event.data;
    if (requests.has(message.id)) {
        const settle = requests.get(message.id);
        requests.delete(message.id);
        settle(message);
        return;
    }
    const forPending = pending !== null && message.token === pending.token;
    const forCurrent = current !== null && message.token === current.token;
    if (!forPending && !forCurrent) {
        return;
    }
    if (message.type === 'header') {
        onHeader(message);
    }
    if (message.type === 'details') {
        onDetails(message);
    }
    if (message.type === 'preview') {
        onPreview(message);
    }
    if (message.type === 'cropped') {
        onCropped(message);
    }
    if (message.type === 'failed') {
        onFailed(message);
    }
});

worker.addEventListener('error', (event) => {
    pending = null;
    lastAttempt++;
    for (const settle of requests.values()) {
        settle({
            type: 'failed',
            message: 'The background thread of the page stopped.',
            fromLibrary: false
        });
    }
    requests.clear();
    closeCurrent();
    showWelcome();
    showOpenProblem(`The page could not start its background thread. ${event.message ?? ''}`);
});


// Choices that last between visits

// The choices of guides, of optimizing and of the destination for a batch are
// remembered for the next visit. Storage can be switched off or full, and no
// choice is worth failing over, so both calls give way quietly.
const GUIDES_KEY = 'jpegcrop.guides';
const OPTIMIZE_KEY = 'jpegcrop.optimize';
const SAVE_AS_KEY = 'jpegcrop.saveAs';

function recall(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

// Store a choice for later visits. The result says whether the browser took
// the value. When it did not, the choice still holds for this visit.
function remember(key, value) {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch {
        return false;
    }
}

const rememberedGuides = recall(GUIDES_KEY);
const guidesKnown = [...guidesSelect.options].some((option) => option.value === rememberedGuides);
guidesSelect.value = guidesKnown ? rememberedGuides : 'thirds';
optimizeBox.checked = recall(OPTIMIZE_KEY) === 'yes';

guidesSelect.addEventListener('change', () => {
    remember(GUIDES_KEY, guidesSelect.value);
    render();
});

optimizeBox.addEventListener(
    'change',
    () => remember(OPTIMIZE_KEY, optimizeBox.checked ? 'yes' : 'no')
);

// Saving into a folder needs a browser that lets a page write to one.
if (!('showDirectoryPicker' in window)) {
    saveAsSelect.querySelector('[value="folder"]').remove();
}
const rememberedSaveAs = recall(SAVE_AS_KEY);
if ([...saveAsSelect.options].some((option) => option.value === rememberedSaveAs)) {
    saveAsSelect.value = rememberedSaveAs;
}
saveAsSelect.addEventListener('change', () => remember(SAVE_AS_KEY, saveAsSelect.value));


// Explanations

element('open-help').addEventListener('click', openHelp);

// Apple keyboards have Command where others have Ctrl, and every shortcut
// of the page takes either. The page is written with Ctrl, and on an Apple
// system the word is changed wherever keys are described. This matters most
// for Ctrl with a click, which there opens a menu and never starts a drag.
if (/Mac|iPhone|iPad/.test(navigator.userAgentData?.platform ?? navigator.platform)) {
    const reword = (text) => text.replace(/\bCtrl\b/g, 'Command');
    for (const tipped of document.querySelectorAll('[data-keys]')) {
        tipped.dataset.keys = reword(tipped.dataset.keys);
    }
    for (const place of [stageHelp, helpDialog]) {
        const walker = document.createTreeWalker(place, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            walker.currentNode.nodeValue = reword(walker.currentNode.nodeValue);
        }
    }
}

// A button with a question mark opens and closes the explanation that
// follows its control. The explanation is part of the page, so it works the
// same with a mouse, a finger and a keyboard, and a screen reader finds it
// right after the button.
for (const button of document.querySelectorAll('.tip-button')) {
    const tip = element(button.getAttribute('aria-controls'));
    const show = (open) => {
        button.setAttribute('aria-expanded', String(open));
        tip.hidden = !open;
    };
    button.addEventListener('click', () => show(tip.hidden));
    button.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !tip.hidden) {
            show(false);
        }
    });
}

// A button whose label is short gets a longer one in a tooltip, for a mouse
// that rests on it and for the keyboard focus. The tooltip stays up while the
// pointer is over it and goes away on Escape. It holds a description of the
// button, then the keys with the same effect, and a button can have either
// without the other. The keys are left out where there is no keyboard.
const TIPPED = '[data-tip], [data-keys]';
let tooltipTimer = 0;

function showTooltip(target) {
    const {tip, keys} = target.dataset;
    const text = [tip, touchOnly ? undefined : keys].filter(Boolean).join('. ');
    if (text === '') {
        return;
    }
    tooltip.textContent = text;
    tooltip.hidden = false;
    const box = target.getBoundingClientRect();
    const size = tooltip.getBoundingClientRect();
    const left =
        clamp(box.left + box.width / 2 - size.width / 2, 8, window.innerWidth - size.width - 8);
    const above = box.top - size.height - 6;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${above >= 8 ? above : box.bottom + 6}px`;
}

function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltip.hidden = true;
}

document.addEventListener('pointerover', (event) => {
    if (event.pointerType !== 'mouse') {
        return;
    }
    const target = event.target.closest(TIPPED);
    clearTimeout(tooltipTimer);
    if (target) {
        tooltipTimer = setTimeout(() => showTooltip(target), 500);
    } else if (event.target !== tooltip) {
        tooltipTimer = setTimeout(hideTooltip, 150);
    }
});

document.addEventListener('pointerdown', hideTooltip);

document.addEventListener('focusin', (event) => {
    if (event.target.matches(TIPPED) && event.target.matches(':focus-visible')) {
        showTooltip(event.target);
    }
});

document.addEventListener('focusout', hideTooltip);


// Ways to hand the page a file

element('choose-file').addEventListener('click', () => fileInput.click());
element('open-another').addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', () => {
    openFiles([...fileInput.files]);
    fileInput.value = '';
});

const holdsFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');

window.addEventListener('dragover', (event) => {
    if (!holdsFiles(event)) {
        return;
    }
    event.preventDefault();
    welcome.classList.add('dragging');
    workspace.classList.add('dragging');
});

for (const type of ['dragleave', 'dragend', 'drop']) {
    window.addEventListener(type, () => {
        welcome.classList.remove('dragging');
        workspace.classList.remove('dragging');
    });
}

window.addEventListener('drop', (event) => {
    if (!holdsFiles(event)) {
        return;
    }
    event.preventDefault();
    openFiles([...event.dataTransfer.files]);
});

window.addEventListener('paste', (event) => {
    openFiles([...(event.clipboardData?.files ?? [])]);
});

// An installed copy of the page can be chosen to open JPEG files from the
// file manager of the system, which hands them over through this queue.
if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (launch) => {
        openFiles(await Promise.all((launch.files ?? []).map((handle) => handle.getFile())));
    });
}


// Images shared to an installed copy of the page from another app go to
// the service worker in sw.js, which stores them and sends the browser here
// with a mark in the address. Pick the images up and clear both.
async function openSharedPictures() {
    if (!new URLSearchParams(location.search).has('shared')) {
        return;
    }
    window.history.replaceState(window.history.state, '', location.pathname + location.hash);
    try {
        const store = await caches.open('lossless-jpeg-crop-shared');
        const files = [];
        for (const request of await store.keys()) {
            const stored = await store.match(request);
            await store.delete(request);
            const name = decodeURIComponent(stored.headers.get('X-File-Name') ?? 'shared.jpg');
            files.push(new File([await stored.blob()], name, {type: 'image/jpeg'}));
        }
        openFiles(files);
    } catch {
        // Without storage there is nothing to pick up.
    }
}

openSharedPictures();

element('skip-link').addEventListener('click', (event) => {
    event.preventDefault();
    fields.left.focus();
});


// Installing

// Some browsers hand the page the means to start an installation itself.
// The help then offers a button for it, and withdraws the button once it
// has been used, because the offer is good for one use.
let installOffer = null;

window.addEventListener('beforeinstallprompt', (event) => {
    installOffer = event;
    element('install').hidden = false;
});

element('install').addEventListener('click', () => {
    installOffer?.prompt();
    installOffer = null;
    element('install').hidden = true;
});

window.addEventListener('appinstalled', () => {
    element('install').hidden = true;
});


// Working offline

// The service worker keeps a copy of the site, so that the page opens without
// a network and can be installed as an app. Browsers allow a service worker
// only on a secure origin. A page served from another machine over plain HTTP
// is not on one, and there the page works as before without the worker.
if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
}
