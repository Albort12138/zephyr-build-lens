// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const path = require('node:path');

// Node normalizes separators and dot segments but preserves Windows drive case.
// Use a comparison key without rewriting paths passed to tools, stored or shown.
// Fold only the drive: directory names may be case-sensitive, including on Windows.
function pathKey(filename) {
  return path.resolve(filename).replace(/^[a-z]:/i, drive => drive.toUpperCase());
}

function samePath(left, right) {
  return typeof left === 'string' && left.length > 0 && typeof right === 'string' && right.length > 0
    && pathKey(left) === pathKey(right);
}

module.exports = { pathKey, samePath };
