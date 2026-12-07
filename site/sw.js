// SPDX-FileCopyrightText: 2026 Eta
//
// SPDX-License-Identifier: Zlib

// This file is the service worker, which lets the page start and work without
// a network once it has been opened.
//
// It answers every request from the network when it can, so an online visitor
// always gets the server's current files, and a new version of the site needs
// no change to this file. It answers from its own copy only when the network
// fails.
//
// That copy is always a whole set. It is written when the service worker is
// installed and again after every page load that reached the server, and each
// time all the files are fetched before any is stored. A copy that grew file
// by file could mix scripts from one version of the site with a WebAssembly
// module from another, and replacing the whole set at once rules that out.

const COPY = 'lossless-jpeg-crop';

// Images shared by another app wait in this cache until the page collects
// them.
const SHARED = 'lossless-jpeg-crop-shared';

// This list holds every file of the site. A file added to the site has to be
// added here to be available offline.
const FILES = [
    './',
    'index.html',
    'style.css',
    'app.js',
    'selection.js',
    'metadata.js',
    'presets.js',
    'codec.js',
    'worker.js',
    'zip.js',
    'jpegcrop.wasm',
    'jpegopt.wasm',
    'manifest.webmanifest',
    'icons/icon.svg',
    'icons/icon-192.png',
    'icons/icon-512.png',
    'icons/icon-maskable-512.png',
    'icons/apple-touch-icon.png',
    'licenses/libjpeg-turbo-LICENSE.md',
    'licenses/mozjpeg-LICENSE.md',
    'licenses/README.ijg',
];

// Fetch the whole set and store it. Nothing is stored unless every file
// arrived, so a failure leaves the previous copy as it was. The requests
// skip the HTTP cache of the browser, which could hand back files of
// different ages.
async function storeCopy() {
    const requests = FILES.map((file) => new Request(file, {cache: 'no-cache'}));
    const copy = await caches.open(COPY);
    await copy.addAll(requests);
}

self.addEventListener('install', (event) => {
    event.waitUntil(storeCopy().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

async function answer(event) {
    try {
        const response = await fetch(event.request);
        // A page load that reached the server is the moment to bring the copy
        // up to date. A failure here only means that the copy stays older.
        if (event.request.mode === 'navigate' && response.ok) {
            event.waitUntil(storeCopy().catch(() => {}));
        }
        return response;
    } catch (error) {
        const copy = await caches.open(COPY);
        const stored = await copy.match(event.request, {ignoreSearch: true});
        if (stored) {
            return stored;
        }
        throw error;
    }
}

// The manifest tells the system to share images by posting a form to the
// address share. No server has to answer that address. The images are put in
// storage here, in their order of arrival, and the browser is sent on to the
// page with a mark in the address that tells app.js to collect them. Images
// from an earlier share that were never collected make way.
async function receiveShare(request) {
    const form = await request.formData();
    const pictures = form.getAll('picture').filter((entry) => entry instanceof File);
    const store = await caches.open(SHARED);
    for (const stale of await store.keys()) {
        await store.delete(stale);
    }
    for (const [index, picture] of pictures.entries()) {
        await store.put(
            `picture-${index}`,
            new Response(picture, {
                headers:
                    {'Content-Type': 'image/jpeg', 'X-File-Name': encodeURIComponent(picture.name)},
            })
        );
    }
    return Response.redirect('./?shared', 303);
}

self.addEventListener('fetch', (event) => {
    const address = new URL(event.request.url);
    if (address.origin !== self.location.origin) {
        return;
    }
    const isShare = address.href === new URL('share', self.registration.scope).href;
    if (event.request.method === 'POST' && isShare) {
        event.respondWith(receiveShare(event.request));
    } else if (event.request.method === 'GET') {
        event.respondWith(answer(event));
    }
});
