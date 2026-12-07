/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This header holds the code shared by this project's two WebAssembly modules.
 * jpegcrop.c is built against libjpeg-turbo and jpegopt.c against mozjpeg, and
 * each includes this file once, after the include path has been pointed at its
 * library.
 *
 * The modules are called from a web page's JavaScript. That page gives a
 * module the bytes of a file, calls an entry point, and reads the result from
 * the output buffer. It creates a fresh module instance for each job, so the
 * state here is static and a job leaves its results allocated.
 *
 * The functions here plug into the libraries through three interfaces
 * documented by libjpeg for the purpose, which are its error manager, its
 * data source manager and its data destination manager. */

#ifndef JPEGCROP_COMMON_H
#define JPEGCROP_COMMON_H

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "jpeglib.h"

/* jpeglib.h reads the build configuration, and the list of message codes in
 * jerror.h depends on that configuration, so jerror.h has to be included
 * second. This comment between the two includes also keeps clang-format
 * from sorting them together. */
#include "jerror.h"

#define EXPORT(name) __attribute__((export_name(#name)))

/* The page's JavaScript supplies these two functions. Its fail function
 * throws, which unwinds every WebAssembly frame of the current call. */
__attribute__((import_module("env"), import_name("fail"), noreturn)) void host_fail(
    const char *message
);

__attribute__((import_module("env"), import_name("warn"))) void host_warn(const char *message);

static struct jpeg_error_mgr error_manager;
static unsigned char warning_reported[JMSG_LASTMSGCODE];

/* This flag is set when a decoder asked for more input than the file holds. */
static int input_ran_out;

static JOCTET *output_bytes;
static size_t output_capacity;
static size_t output_length;

/* Error handling */

static void on_error(j_common_ptr common) {
    char message[JMSG_LENGTH_MAX];

    (*common->err->format_message)(common, message);
    host_fail(message);
}

/* Pass each kind of warning to the page once. A damaged file can raise the
 * same warning for each of its blocks. */
static void on_message(j_common_ptr common, int level) {
    struct jpeg_error_mgr *err = common->err;
    char message[JMSG_LENGTH_MAX];

    if (level >= 0) {
        return;
    }

    err->num_warnings++;
    if (err->msg_code >= 0 && err->msg_code < JMSG_LASTMSGCODE) {
        if (warning_reported[err->msg_code]) {
            return;
        }
        warning_reported[err->msg_code] = 1;
    }
    (*err->format_message)(common, message);
    host_warn(message);
}

static void on_output_message(j_common_ptr common) {
    char message[JMSG_LENGTH_MAX];

    (*common->err->format_message)(common, message);
    host_warn(message);
}

static struct jpeg_error_mgr *errors(void) {
    jpeg_std_error(&error_manager);
    error_manager.error_exit = on_error;
    error_manager.emit_message = on_message;
    error_manager.output_message = on_output_message;
    return &error_manager;
}

static void *allocate_or_fail(size_t size) {
    void *block = malloc(size);

    if (block == NULL) {
        host_fail("Out of memory");
    }
    return block;
}

/* Reading from a byte array */

static void reader_start(j_decompress_ptr decoder) {
    (void)decoder;
}

/* The whole file is handed to the decoder up front, so a request for more
 * input means that the file ends early. Supply an end of image marker so
 * that the decoder returns its partial result. The memory source bundled
 * with both libraries does the same. */
static boolean reader_fill(j_decompress_ptr decoder) {
    static const JOCTET end_of_image[2] = {0xFF, JPEG_EOI};

    WARNMS(decoder, JWRN_JPEG_EOF);
    input_ran_out = 1;
    decoder->src->next_input_byte = end_of_image;
    decoder->src->bytes_in_buffer = sizeof(end_of_image);
    return TRUE;
}

static void reader_skip(j_decompress_ptr decoder, long count) {
    struct jpeg_source_mgr *reader = decoder->src;

    if (count <= 0) {
        return;
    }
    while ((size_t)count > reader->bytes_in_buffer) {
        count -= (long)reader->bytes_in_buffer;
        reader_fill(decoder);
    }
    reader->next_input_byte += count;
    reader->bytes_in_buffer -= (size_t)count;
}

static void reader_finish(j_decompress_ptr decoder) {
    (void)decoder;
}

static void read_from(
    j_decompress_ptr decoder,
    struct jpeg_source_mgr *reader,
    const JOCTET *bytes,
    size_t size
) {
    reader->init_source = reader_start;
    reader->fill_input_buffer = reader_fill;
    reader->skip_input_data = reader_skip;
    reader->resync_to_restart = jpeg_resync_to_restart;
    reader->term_source = reader_finish;
    reader->next_input_byte = bytes;
    reader->bytes_in_buffer = size;
    decoder->src = reader;
}

/* Writing to a growing byte array */

static struct jpeg_destination_mgr output_writer;

static void writer_start(j_compress_ptr encoder) {
    encoder->dest->next_output_byte = output_bytes;
    encoder->dest->free_in_buffer = output_capacity;
}

/* The encoder calls this function when the buffer is full. The function
 * makes the buffer twice as large and keeps the bytes written so far. */
static boolean writer_grow(j_compress_ptr encoder) {
    size_t used = output_capacity;
    JOCTET *larger;

    if (output_capacity > SIZE_MAX / 2) {
        ERREXIT1(encoder, JERR_OUT_OF_MEMORY, 0);
    }
    larger = realloc(output_bytes, output_capacity * 2);
    if (larger == NULL) {
        ERREXIT1(encoder, JERR_OUT_OF_MEMORY, 0);
    }
    output_bytes = larger;
    output_capacity *= 2;
    encoder->dest->next_output_byte = output_bytes + used;
    encoder->dest->free_in_buffer = output_capacity - used;
    return TRUE;
}

static void writer_finish(j_compress_ptr encoder) {
    output_length = output_capacity - encoder->dest->free_in_buffer;
}

static void write_to_output(j_compress_ptr encoder, size_t initial_capacity) {
    output_capacity = initial_capacity < 4096 ? 4096 : initial_capacity;
    output_bytes = allocate_or_fail(output_capacity);
    output_length = 0;
    output_writer.init_destination = writer_start;
    output_writer.empty_output_buffer = writer_grow;
    output_writer.term_destination = writer_finish;
    encoder->dest = &output_writer;
}

/* Entry points common to both modules */

/* Return a block of memory for the page to fill, such as the bytes of the
 * file to open. */
EXPORT(allocate)
void *allocate(size_t size) {
    return allocate_or_fail(size);
}

EXPORT(output_data)
const uint8_t *output_data(void) {
    return output_bytes;
}

EXPORT(output_size)
uint32_t output_size(void) {
    return (uint32_t)output_length;
}

#endif
