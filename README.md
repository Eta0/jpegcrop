# Lossless JPEG crop

This is a static web page that crops JPEG images without re-encoding them,
like `jpegtran -crop`. A JPEG file stores an image as a grid of small blocks
of quantized DCT coefficients. The page copies the blocks inside the crop
rectangle into a new file unchanged, so every remaining pixel is identical to
the original. The work happens in the browser, in libjpeg-turbo compiled to
WebAssembly, and an opened file is never sent anywhere.

Metadata is kept unless the user unticks it, and every saved file gets
Huffman tables optimized for its data. As an option, mozjpeg searches for a
smaller encoding of the same coefficients. Images with the same stored size
and orientation can be opened together and cropped with one rectangle. Their
crops are saved as a ZIP archive, into a folder, or as separate downloads. A
rectangle can be saved as a preset for images of similar proportions, or
shared as a link.

## Hosting

A web server needs only the `site` directory, which can be copied to any
static host as it is. Every address in it is relative, so the page also
works from a subdirectory.

The page has to be opened over HTTP, because browsers refuse to start a
module worker or load WebAssembly from a `file` address. Any static server
will do for a local trial, such as the one bundled with Python:

    python3 -m http.server 8765 --bind 127.0.0.1 --directory site

Browsers can install the page as an app, and it works offline after the first
visit. Both features depend on a service worker, and browsers allow service
workers only over HTTPS or on `localhost`. A copy served over plain HTTP
from another machine works without them.

The page makes no requests outside its own origin, and a content security
policy in `site/index.html` enforces this, so opened files cannot leave the
device. The service worker prefers the network to its cache, so visitors get
a newly uploaded version on their next visit.

## Building

The compiled modules are kept in the repository, so the site and the tests
work without a build.

The build needs CMake 3.24 or newer, Ninja, and a clang with the wasm32
target, along with `wasm-ld` and `llvm-ar`. The LLVM packages for Linux,
macOS and Windows contain all three, although some Linux distributions put
`wasm-ld` in a separate `lld` package. Emscripten is not used. The commands
are the same on every system:

    cmake --preset wasm
    cmake --build --preset wasm
    ctest --preset wasm

The first command downloads the libjpeg-turbo and mozjpeg sources at the
commits listed under "Where the parts come from". The second compiles
`site/jpegcrop.wasm`, `site/jpegopt.wasm` and `test/libc-test.wasm` and
copies them into place. The third runs the node tests against the new
modules.

To build from source trees already on disk, pass their paths to the first
command. A library with a given path is not downloaded:

    cmake --preset wasm -DFETCHCONTENT_SOURCE_DIR_LIBJPEG_TURBO=/path/to/libjpeg-turbo -DFETCHCONTENT_SOURCE_DIR_MOZJPEG=/path/to/mozjpeg

If the right clang is not first on the path, add `-DCMAKE_C_COMPILER=` with
its full path to the same command.

The build is freestanding, so the C library comes from `wasm/libc`. It
provides an allocator that reuses freed memory, `snprintf` with the integer
and string conversions of standard C, and the memory and string functions.
It has no floating point formatting and no math functions, because neither
module uses them.

## Tests

The node tests cover the crop rectangle's geometry, the crop and optimizer
modules, the ZIP writer, the presets and the C library. Each test is a
single file run directly by node, as in `node test/crop.test.mjs`, and none
of them needs a build. After a build, `ctest --preset wasm` runs them all.

The C library has a second test that runs natively, where the address and
undefined behaviour sanitizers are available. It runs the allocator tests
against a simulated WebAssembly memory, and it checks the formatter against
the host's `snprintf` on random conversions. It needs GCC or clang and takes
several minutes. These commands build and run it:

    cmake --preset native
    cmake --build --preset native
    ctest --preset native

## Layout

The `site` directory is the page itself. The document is `index.html` with
`style.css`, and the user interface is `app.js`. The geometry of the crop
rectangle is in `selection.js`, which never touches the document, so node
can test it. Jobs run on a background thread in `worker.js`, which calls the
WebAssembly modules through `codec.js`. Exif data, thumbnails and other file
segments are read by `metadata.js`, archives of several crops are written by
`zip.js`, and presets and crop links are handled by `presets.js`. The
installable app consists of `sw.js`, `manifest.webmanifest`, the icons, and
the screenshots for the install dialog. The two libraries' license documents
are in `site/licenses`.

The `wasm` directory holds the C code. The wrappers around libjpeg-turbo and
mozjpeg are `jpegcrop.c` and `jpegopt.c`, and their shared code is in
`common.h`. The C library and its tests are in `libc`. The two libraries'
own build systems normally generate their configuration headers, and
`config` holds handwritten replacements.

The node tests are in `test`, and the CMake toolchain file is in `cmake`.
The C and JavaScript are formatted by clang-format in the style given by
`.clang-format`.

## Where the parts come from

The JPEG codec and the lossless transformation are the work of the
Independent JPEG Group and of the libjpeg-turbo and mozjpeg authors. None of
their source code is in this repository. The build takes it from these two
commits:

| Library       | Version | Commit                                     |
| ------------- | ------- | ------------------------------------------ |
| libjpeg-turbo | 3.2.2   | `33a062fc202a30aa32aaeee9debc9e4143f70716` |
| mozjpeg       | 5.0.0   | `08265790774cd0714832c9e675522acbe5581437` |

Their code is present in compiled form in `site/jpegcrop.wasm` and
`site/jpegopt.wasm`. Their license documents are copied unchanged into
`site/licenses`, and the page's help links to them. The six headers in
`wasm/config` were written for this project, but they follow the libraries'
templates closely, so they keep the libraries' copyright lines next to this
project's.

Everything else was written for this project. Each wrapper's header comment
says which parts of its module come from the library and which from the
wrapper.

## License

The parts written for this project are copyright 2026 Eta and are under the
zlib license, whose text is in `LICENSE`. The libjpeg-turbo and mozjpeg code
in the two modules is under the Independent JPEG Group's license.

The repository follows the REUSE specification. Every source file states
its copyright and license in a header, `REUSE.toml` states them for files
that cannot hold a header, and the `LICENSES` directory holds the full
texts.
