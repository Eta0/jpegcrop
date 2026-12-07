/* SPDX-FileCopyrightText: 2026 Eta
 *
 * SPDX-License-Identifier: Zlib
 */

#ifndef SHIM_CTYPE_H
#define SHIM_CTYPE_H

static inline int isdigit(int character) {
    return character >= '0' && character <= '9';
}

#endif
