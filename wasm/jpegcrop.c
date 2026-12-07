/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

/* This file holds the WebAssembly entry points for cropping a JPEG without
 * re-encoding it. A web page's JavaScript calls them.
 *
 * The crop copies quantized DCT coefficients from the source file to the
 * output through transupp, the transform module behind jpegtran in
 * libjpeg-turbo. Two helper entry points decode a JPEG to a small RGBA image
 * and encode an RGBA image as a JPEG. The page uses them to redraw embedded
 * thumbnails and to preview files when the browser cannot display them.
 *
 * All state is static. The page creates a fresh module instance for each job,
 * so an instance never serves two files, and an instance that failed half way
 * through a job is discarded instead of being cleaned up.
 *
 * The codec and the transform module are the work of the libjpeg-turbo
 * project and of the Independent JPEG Group before it, and none of their
 * code is in this file. The build compiles it from the libjpeg-turbo
 * sources, unchanged, at the commit given in wasm/CMakeLists.txt. */

#include "common.h"
#include "transupp.h"

/* This is the largest number of scans whose layout is copied from the source
 * to the output. A progressive file from an ordinary encoder has about ten. */
#define MAX_RECORDED_SCANS 256

static struct jpeg_decompress_struct source;
static struct jpeg_source_mgr source_reader;
static struct jpeg_progress_mgr scan_recorder;
static const JOCTET *input_start;
static size_t input_size;
static int coefficients_were_read;

static jpeg_scan_info recorded_scans[MAX_RECORDED_SCANS];
static int scans_seen;
static int scan_layout_was_copied;

static uint32_t rendered_width;
static uint32_t rendered_height;

/* Scan layout */

/* libjpeg-turbo calls this hook between input steps while it reads
 * coefficients. Each scan header has been parsed by the time the hook runs,
 * so the hook can note how the scan divides the coefficients. */
static void record_scan(j_common_ptr common) {
    j_decompress_ptr decoder = (j_decompress_ptr)common;
    jpeg_scan_info *scan;

    if (decoder->input_scan_number <= scans_seen) {
        return;
    }
    scans_seen = decoder->input_scan_number;
    if (scans_seen > MAX_RECORDED_SCANS) {
        return;
    }

    scan = &recorded_scans[scans_seen - 1];
    scan->comps_in_scan = decoder->comps_in_scan;
    for (int i = 0; i < decoder->comps_in_scan; i++) {
        scan->component_index[i] = decoder->cur_comp_info[i]->component_index;
    }

    if (decoder->progressive_mode) {
        scan->Ss = decoder->Ss;
        scan->Se = decoder->Se;
        scan->Ah = decoder->Ah;
        scan->Al = decoder->Al;
    } else {
        /* A sequential decoder ignores these four fields, and some encoders
         * write values into them that are invalid in a scan script. */
        scan->Ss = 0;
        scan->Se = DCTSIZE2 - 1;
        scan->Ah = 0;
        scan->Al = 0;
    }
}

/* Tell whether the encoder would accept the recorded scans as a scan script.
 * The decoder only warns about a progression that breaks the rules, while
 * the encoder stops with an error, so the rules of validate_script in
 * jcmaster.c are repeated here to decide in advance. */
static int recorded_scans_form_valid_script(void) {
    int last_bit[MAX_COMPONENTS][DCTSIZE2];
    int component_sent[MAX_COMPONENTS];
    int progressive = source.progressive_mode;
    int max_shift = source.data_precision == 12 ? 13 : 10;

    if (scans_seen < 1 || scans_seen > MAX_RECORDED_SCANS) {
        return 0;
    }

    for (int c = 0; c < MAX_COMPONENTS; c++) {
        component_sent[c] = 0;
        for (int k = 0; k < DCTSIZE2; k++) {
            last_bit[c][k] = -1;
        }
    }

    for (int s = 0; s < scans_seen; s++) {
        const jpeg_scan_info *scan = &recorded_scans[s];
        int count = scan->comps_in_scan;

        if (count < 1 || count > MAX_COMPS_IN_SCAN) {
            return 0;
        }
        for (int i = 0; i < count; i++) {
            int component = scan->component_index[i];
            if (component < 0 || component >= source.num_components) {
                return 0;
            }
            if (i > 0 && component <= scan->component_index[i - 1]) {
                return 0;
            }
        }

        if (!progressive) {
            for (int i = 0; i < count; i++) {
                if (component_sent[scan->component_index[i]]) {
                    return 0;
                }
                component_sent[scan->component_index[i]] = 1;
            }
            continue;
        }

        if (scan->Ss < 0 || scan->Ss >= DCTSIZE2 || scan->Se < scan->Ss || scan->Se >= DCTSIZE2 ||
            scan->Ah < 0 || scan->Ah > max_shift || scan->Al < 0 || scan->Al > max_shift) {
            return 0;
        }
        if (scan->Ss == 0 ? scan->Se != 0 : count != 1) {
            return 0;
        }

        for (int i = 0; i < count; i++) {
            int *bits = last_bit[scan->component_index[i]];

            if (scan->Ss != 0 && bits[0] < 0) {
                return 0;
            }
            for (int k = scan->Ss; k <= scan->Se; k++) {
                if (bits[k] < 0 ? scan->Ah != 0 : scan->Ah != bits[k] || scan->Al != scan->Ah - 1) {
                    return 0;
                }
                bits[k] = scan->Al;
            }
        }
    }

    for (int c = 0; c < source.num_components; c++) {
        if (progressive ? last_bit[c][0] < 0 : !component_sent[c]) {
            return 0;
        }
    }
    return 1;
}

/* Entry points */

/* Parse the headers of the JPEG file held in the given bytes and keep every
 * application and comment segment. The bytes must stay in place for the life
 * of the instance. */
EXPORT(open_image)
void open_image(const uint8_t *bytes, size_t size) {
    input_start = bytes;
    input_size = size;

    source.err = errors();
    jpeg_create_decompress(&source);
    read_from(&source, &source_reader, bytes, size);

    jpeg_save_markers(&source, JPEG_COM, 0xFFFF);
    for (int n = 0; n < 16; n++) {
        jpeg_save_markers(&source, JPEG_APP0 + n, 0xFFFF);
    }

    scan_recorder.progress_monitor = record_scan;
    source.progress = &scan_recorder;

    jpeg_read_header(&source, TRUE);
}

/* Read the rest of the opened file without transforming it. Afterwards the
 * segment list is complete and the scan count and the size of the image
 * data are known. */
EXPORT(read_to_end)
void read_to_end(void) {
    jpeg_read_coefficients(&source);
    coefficients_were_read = 1;
}

static int block_grid_width(void) {
    return (source.num_components == 1 ? 1 : source.max_h_samp_factor) * DCTSIZE;
}

static int block_grid_height(void) {
    return (source.num_components == 1 ? 1 : source.max_v_samp_factor) * DCTSIZE;
}

/* Crop the opened file to the given rectangle and write the result to the
 * output buffer as a JPEG stream that holds no application or comment
 * segments. The left and top edges must be multiples of grid_width and
 * grid_height, because a coefficient block can be copied but not split. */
EXPORT(crop)
void crop(uint32_t left, uint32_t top, uint32_t width, uint32_t height) {
    static struct jpeg_compress_struct target;
    jpeg_transform_info transform;
    jvirt_barray_ptr *source_coefficients;
    jvirt_barray_ptr *target_coefficients;

    if (left % (uint32_t)block_grid_width() != 0 || top % (uint32_t)block_grid_height() != 0) {
        host_fail("The crop origin is not on the block grid");
    }

    /* The transform module reads a rectangle that reaches past the image as
     * a request to extend the canvas, so that case is refused here. */
    if (width < 1 || height < 1 || left >= source.image_width ||
        width > source.image_width - left || top >= source.image_height ||
        height > source.image_height - top) {
        host_fail("The crop rectangle does not lie inside the image");
    }

    memset(&transform, 0, sizeof(transform));
    transform.transform = JXFORM_NONE;
    transform.crop = TRUE;
    transform.crop_xoffset = left;
    transform.crop_xoffset_set = JCROP_POS;
    transform.crop_yoffset = top;
    transform.crop_yoffset_set = JCROP_POS;
    transform.crop_width = width;
    transform.crop_width_set = JCROP_POS;
    transform.crop_height = height;
    transform.crop_height_set = JCROP_POS;

    /* The transform module has to request its work arrays before the decoder
     * allocates the coefficient arrays. */
    if (!jtransform_request_workspace(&source, &transform) || transform.output_width != width ||
        transform.output_height != height) {
        host_fail("The crop rectangle was not accepted");
    }

    source_coefficients = jpeg_read_coefficients(&source);
    coefficients_were_read = 1;

    target.err = source.err;
    jpeg_create_compress(&target);
    jpeg_copy_critical_parameters(&source, &target);
    target_coefficients =
        jtransform_adjust_parameters(&source, &target, source_coefficients, &transform);

    /* The page writes the segments of the source file back in their original
     * order, including any JFIF and Adobe segments, so the encoder must not
     * write its own. */
    target.write_JFIF_header = FALSE;
    target.write_Adobe_marker = FALSE;

    /* Tables built for the source can lack a code needed by the cropped
     * image, so the encoder always derives Huffman tables from the output. */
    target.optimize_coding = TRUE;
    target.arith_code = source.arith_code;
    target.restart_interval = source.restart_interval;
    target.restart_in_rows = 0;

    scan_layout_was_copied = recorded_scans_form_valid_script();
    if (scan_layout_was_copied) {
        target.scan_info = recorded_scans;
        target.num_scans = scans_seen;
    } else if (source.progressive_mode) {
        jpeg_simple_progression(&target);
    }

    write_to_output(&target, input_size / 2);
    jpeg_write_coefficients(&target, target_coefficients);
    jtransform_execute_transformation(&source, &target, source_coefficients, &transform);
    jpeg_finish_compress(&target);
    jpeg_finish_decompress(&source);
}

/* Fit an image of the given size inside a box without enlarging it. */
static void fit_inside(
    uint32_t width,
    uint32_t height,
    uint32_t max_width,
    uint32_t max_height,
    uint32_t *fitted_width,
    uint32_t *fitted_height
) {
    uint64_t w = width, h = height;

    if (max_width < 1) {
        max_width = 1;
    }
    if (max_height < 1) {
        max_height = 1;
    }

    if (w * max_height > h * max_width) {
        *fitted_width = width < max_width ? width : max_width;
        *fitted_height = (uint32_t)((h * *fitted_width + w / 2) / w);
    } else {
        *fitted_height = height < max_height ? height : max_height;
        *fitted_width = (uint32_t)((w * *fitted_height + h / 2) / h);
    }
    if (*fitted_width < 1) {
        *fitted_width = 1;
    }
    if (*fitted_height < 1) {
        *fitted_height = 1;
    }
}

/* Bring a sample of the given bit depth to eight bits. */
static inline uint8_t to_eight_bits(unsigned sample, int precision) {
    return (uint8_t)(precision >= 8 ? sample >> (precision - 8) : sample << (8 - precision));
}

/* Decode the JPEG file held in the given bytes to RGBA at a size that fits
 * inside the given box, and leave the pixels in the output buffer. The file
 * is decoded at the smallest scale offered by libjpeg-turbo at or above the
 * fitted size, and neighbouring pixels are then averaged down to that size. */
EXPORT(render)
void render(const uint8_t *bytes, size_t size, uint32_t max_width, uint32_t max_height) {
    static struct jpeg_decompress_struct decoder;
    static struct jpeg_source_mgr reader;
    uint32_t width, height;
    int precision, inverted_cmyk;

    decoder.err = errors();
    jpeg_create_decompress(&decoder);
    read_from(&decoder, &reader, bytes, size);
    jpeg_read_header(&decoder, TRUE);

    fit_inside(decoder.image_width, decoder.image_height, max_width, max_height, &width, &height);

    if (decoder.jpeg_color_space == JCS_CMYK || decoder.jpeg_color_space == JCS_YCCK) {
        decoder.out_color_space = JCS_CMYK;
    } else {
        decoder.out_color_space = JCS_EXT_RGBA;
    }

    /* Adobe software stores ink values inverted and marks its files with an
     * Adobe segment. No other CMYK JPEG files in common use say which way
     * round their values are, so the rest are taken as not inverted. */
    inverted_cmyk = decoder.saw_Adobe_marker;

    decoder.scale_denom = 8;
    for (decoder.scale_num = 1; decoder.scale_num < 8; decoder.scale_num++) {
        jpeg_calc_output_dimensions(&decoder);
        if (decoder.output_width >= width && decoder.output_height >= height) {
            break;
        }
    }
    jpeg_start_decompress(&decoder);

    uint32_t decoded_width = decoder.output_width;
    uint32_t decoded_height = decoder.output_height;
    precision = decoder.data_precision;

    /* Both output colour spaces chosen above have four samples per pixel. */
    size_t row_samples = (size_t)decoded_width * 4;
    uint8_t *row = allocate_or_fail(row_samples);
    uint16_t *wide_row = precision > 8 ? allocate_or_fail(row_samples * sizeof(uint16_t)) : NULL;
    uint32_t *column_of = allocate_or_fail(decoded_width * sizeof(uint32_t));
    uint32_t *column_count = allocate_or_fail(width * sizeof(uint32_t));
    uint64_t *sums = allocate_or_fail((size_t)width * 4 * sizeof(uint64_t));

    if ((uint64_t)width * height > SIZE_MAX / 4) {
        host_fail("Out of memory");
    }
    uint8_t *pixels = allocate_or_fail((size_t)width * height * 4);

    memset(column_count, 0, width * sizeof(uint32_t));
    for (uint32_t x = 0; x < decoded_width; x++) {
        column_of[x] = (uint32_t)((uint64_t)x * width / decoded_width);
        column_count[column_of[x]]++;
    }

    uint32_t target_row = 0;
    uint32_t rows_in_sum = 0;
    memset(sums, 0, (size_t)width * 4 * sizeof(uint64_t));

    for (uint32_t y = 0; y <= decoded_height; y++) {
        uint32_t row_target =
            y < decoded_height ? (uint32_t)((uint64_t)y * height / decoded_height) : height;

        /* Write out the finished target row before starting the next one. */
        if (row_target != target_row) {
            uint8_t *out = pixels + (size_t)target_row * width * 4;
            for (uint32_t x = 0; x < width; x++) {
                uint64_t count = (uint64_t)column_count[x] * rows_in_sum;
                for (int c = 0; c < 3; c++) {
                    out[x * 4 + c] = (uint8_t)((sums[x * 4 + c] + count / 2) / count);
                }
                out[x * 4 + 3] = 255;
            }
            memset(sums, 0, (size_t)width * 4 * sizeof(uint64_t));
            target_row = row_target;
            rows_in_sum = 0;
        }
        if (y == decoded_height) {
            break;
        }

        if (precision <= 8) {
            JSAMPROW rows[1] = {row};
            jpeg_read_scanlines(&decoder, rows, 1);
            if (precision < 8) {
                for (size_t i = 0; i < row_samples; i++) {
                    row[i] = to_eight_bits(row[i], precision);
                }
            }
        } else if (precision <= 12) {
            J12SAMPROW rows[1] = {(J12SAMPROW)wide_row};
            jpeg12_read_scanlines(&decoder, rows, 1);
            for (size_t i = 0; i < row_samples; i++) {
                row[i] = to_eight_bits((uint16_t)wide_row[i], precision);
            }
        } else {
            J16SAMPROW rows[1] = {wide_row};
            jpeg16_read_scanlines(&decoder, rows, 1);
            for (size_t i = 0; i < row_samples; i++) {
                row[i] = to_eight_bits(wide_row[i], precision);
            }
        }

        if (decoder.out_color_space == JCS_CMYK) {
            for (uint32_t x = 0; x < decoded_width; x++) {
                uint8_t *pixel = row + (size_t)x * 4;
                unsigned black = inverted_cmyk ? pixel[3] : 255u - pixel[3];
                for (int c = 0; c < 3; c++) {
                    unsigned ink = inverted_cmyk ? pixel[c] : 255u - pixel[c];
                    pixel[c] = (uint8_t)((ink * black + 127) / 255);
                }
            }
        }

        for (uint32_t x = 0; x < decoded_width; x++) {
            uint64_t *sum = sums + (size_t)column_of[x] * 4;
            const uint8_t *pixel = row + (size_t)x * 4;
            sum[0] += pixel[0];
            sum[1] += pixel[1];
            sum[2] += pixel[2];
        }
        rows_in_sum++;
    }

    jpeg_finish_decompress(&decoder);
    jpeg_destroy_decompress(&decoder);

    output_bytes = pixels;
    output_length = (size_t)width * height * 4;
    rendered_width = width;
    rendered_height = height;
}

/* Encode an RGBA image as a baseline JPEG with 4:2:0 chroma subsampling
 * and leave the file in the output buffer. The alpha channel is ignored. */
EXPORT(encode)
void encode(
    const uint8_t *pixels,
    uint32_t width,
    uint32_t height,
    int quality,
    int write_jfif_header
) {
    static struct jpeg_compress_struct encoder;

    encoder.err = errors();
    jpeg_create_compress(&encoder);
    write_to_output(&encoder, (size_t)width * height / 2);

    encoder.image_width = width;
    encoder.image_height = height;
    encoder.input_components = 4;
    encoder.in_color_space = JCS_EXT_RGBA;
    jpeg_set_defaults(&encoder);
    jpeg_set_quality(&encoder, quality, TRUE);
    encoder.optimize_coding = TRUE;
    encoder.write_JFIF_header = write_jfif_header ? TRUE : FALSE;

    jpeg_start_compress(&encoder, TRUE);
    while (encoder.next_scanline < encoder.image_height) {
        JSAMPROW rows[1] = {(JSAMPROW)(pixels + (size_t)encoder.next_scanline * width * 4)};
        jpeg_write_scanlines(&encoder, rows, 1);
    }
    jpeg_finish_compress(&encoder);
    jpeg_destroy_compress(&encoder);
}

/* Facts about the opened file */

EXPORT(image_width)
uint32_t image_width(void) {
    return source.image_width;
}

EXPORT(image_height)
uint32_t image_height(void) {
    return source.image_height;
}

/* The crop origin must be a multiple of the block grid size on each axis.
 * The grid is the size of one interleaved unit of all components, which is
 * eight pixels times the largest sampling factor, or eight pixels for an
 * image that has a single component. */
EXPORT(grid_width)
uint32_t grid_width(void) {
    return (uint32_t)block_grid_width();
}

EXPORT(grid_height)
uint32_t grid_height(void) {
    return (uint32_t)block_grid_height();
}

EXPORT(component_count)
uint32_t component_count(void) {
    return (uint32_t)source.num_components;
}

EXPORT(horizontal_sampling)
uint32_t horizontal_sampling(uint32_t component) {
    return (uint32_t)source.comp_info[component].h_samp_factor;
}

EXPORT(vertical_sampling)
uint32_t vertical_sampling(uint32_t component) {
    return (uint32_t)source.comp_info[component].v_samp_factor;
}

EXPORT(color_space)
const char *color_space(void) {
    switch (source.jpeg_color_space) {
        case JCS_GRAYSCALE:
            return "Grayscale";
        case JCS_RGB:
            return "RGB";
        case JCS_YCbCr:
            return "YCbCr";
        case JCS_CMYK:
            return "CMYK";
        case JCS_YCCK:
            return "YCCK";
        default:
            return "Unknown";
    }
}

EXPORT(sample_precision)
uint32_t sample_precision(void) {
    return (uint32_t)source.data_precision;
}

EXPORT(is_progressive)
uint32_t is_progressive(void) {
    return source.progressive_mode ? 1 : 0;
}

EXPORT(is_arithmetic)
uint32_t is_arithmetic(void) {
    return source.arith_code ? 1 : 0;
}

EXPORT(restart_interval)
uint32_t restart_interval(void) {
    return source.restart_interval;
}

/* This function gives the number of scans read so far. The count is complete
 * once the coefficients have been read. */
EXPORT(scan_count)
uint32_t scan_count(void) {
    return (uint32_t)scans_seen;
}

/* This function says whether the last crop wrote its scans in the layout of
   the source file. */
EXPORT(scan_layout_copied)
uint32_t scan_layout_copied(void) {
    return (uint32_t)scan_layout_was_copied;
}

/* This function gives the offset of the first byte past the end of image
 * marker, valid once the coefficients have been read. Anything from this
 * offset to the end of the file is not part of the image. */
EXPORT(picture_end)
uint32_t picture_end(void) {
    if (!coefficients_were_read || input_ran_out) {
        return (uint32_t)input_size;
    }
    return (uint32_t)(source.src->next_input_byte - input_start);
}

static jpeg_saved_marker_ptr segment_at(uint32_t index) {
    jpeg_saved_marker_ptr segment = source.marker_list;

    while (segment != NULL && index > 0) {
        segment = segment->next;
        index--;
    }
    return segment;
}

/* This function gives the application and comment segments read so far, in
   file order. */
EXPORT(segment_count)
uint32_t segment_count(void) {
    uint32_t count = 0;

    for (jpeg_saved_marker_ptr s = source.marker_list; s != NULL; s = s->next) {
        count++;
    }
    return count;
}

/* This function gives the second byte of the marker that starts the segment,
 * such as 0xE1 for APP1. */
EXPORT(segment_marker)
uint32_t segment_marker(uint32_t index) {
    return segment_at(index)->marker;
}

EXPORT(segment_data)
const uint8_t *segment_data(uint32_t index) {
    return segment_at(index)->data;
}

EXPORT(segment_size)
uint32_t segment_size(uint32_t index) {
    return segment_at(index)->data_length;
}

/* Size of the image left in the output buffer by render */

EXPORT(output_width)
uint32_t output_width(void) {
    return rendered_width;
}

EXPORT(output_height)
uint32_t output_height(void) {
    return rendered_height;
}
