/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file holds the WebAssembly entry point that rewrites the image data of
 * a JPEG in the smallest form found by mozjpeg, without changing a
 * coefficient.
 *
 * The coefficients are written as progressive scans. For a YCbCr or a
 * grayscale image mozjpeg first codes a set of candidate scans, measures
 * them, and keeps the layout that came out smallest. For other images it
 * uses a fixed progressive layout. Either way the Huffman tables are fitted
 * to the data of each scan.
 *
 * All of that work is done by mozjpeg, and none of its code is in this
 * file. The build compiles it from the mozjpeg sources, unchanged, at the
 * commit given in wasm/CMakeLists.txt. */

#include "common.h"

/* Rewrite the JPEG file held in the given bytes and leave the result in the
 * output buffer. Application and comment segments are not copied, so the
 * file should be the output of the crop, which has none. */
EXPORT(optimize)
void optimize(const uint8_t *bytes, size_t size) {
    static struct jpeg_decompress_struct source;
    static struct jpeg_source_mgr reader;
    static struct jpeg_compress_struct target;
    jvirt_barray_ptr *coefficients;

    source.err = errors();
    jpeg_create_decompress(&source);
    read_from(&source, &reader, bytes, size);
    jpeg_read_header(&source, TRUE);
    coefficients = jpeg_read_coefficients(&source);

    /* Every encoder created by mozjpeg starts in its profile for the
     * smallest output. In that profile, copying the parameters of the
     * source also sets up the search for the best scans. The search covers
     * images with one component and YCbCr images with three, the same test
     * as in jpeg_search_progression in jcparam.c. For any other image the
     * search has to be switched off before a fixed layout is asked for. */
    target.err = source.err;
    jpeg_create_compress(&target);
    jpeg_copy_critical_parameters(&source, &target);
    if (!(target.num_components == 1 ||
          (target.num_components == 3 && target.jpeg_color_space == JCS_YCbCr))) {
        jpeg_c_set_bool_param(&target, JBOOLEAN_OPTIMIZE_SCANS, FALSE);
        jpeg_simple_progression(&target);
    }
    target.optimize_coding = TRUE;

    /* The file that came in has no JFIF or Adobe segment, and the page adds
     * the segments of the original file itself. */
    target.write_JFIF_header = FALSE;
    target.write_Adobe_marker = FALSE;

    write_to_output(&target, size);
    jpeg_write_coefficients(&target, coefficients);
    jpeg_finish_compress(&target);
    jpeg_finish_decompress(&source);
}
