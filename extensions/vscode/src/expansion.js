// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';

// macro_trace joins verified tokens with one space. Read that representation
// directly, keeping quoted tokens intact. This function is embedded in the
// Webview, so it must be self-contained and cannot use Node APIs.
function formatExpansion(raw) {
  if (!raw || raw.length > 1024 * 1024) return raw;
  const token = /(?:(?:u8|[uUL])?"(?:\\.|[^"\\])*"|[uUL]?'(?:\\.|[^'\\])*'|[^\s"']+)(?: |$)/y;
  const tokens = [];
  while (token.lastIndex < raw.length) {
    const match = token.exec(raw);
    if (!match) return raw;
    tokens.push(match[0].trimEnd());
  }

  const lines = [];
  const stack = [];
  const close = new Map([['(', ')'], ['[', ']'], ['{', '}']]);
  const word = /^[a-zA-Z_]\w*$/;
  const controls = new Set(['if', 'for', 'while', 'switch', 'return']);
  const prefix = new Set(['=', '(', ',', '{', '[', 'return', '?', ':']);
  let depth = 0;
  let line = '';
  function flush() {
    if (line) lines.push('    '.repeat(depth) + line);
    line = '';
  }

  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i], prev = tokens[i - 1], next = tokens[i + 1];
    const top = stack.at(-1);
    if (close.has(part)) {
      if (stack.length >= 64) return raw;
      stack.push(close.get(part));
    } else if ([')', ']', '}'].includes(part)) {
      if (stack.pop() !== part) return raw;
    }

    if (part === '}') {
      flush();
      depth--;
    }
    // Break before a likely top-level function body, but keep an
    // initializer such as '= (struct config) { ... }' together.
    if (part === '{' && !top && prev === ')' && !line.includes('=') && !/^(if|for|while|switch)\b/.test(line)) flush();

    // Only tighten unambiguous boundaries. Never merge separate operator
    // tokens (e.g. "+ +" or "/ *") or change the spelling of a literal.
    const unary = prefix.has(tokens[i - 2]) && (
      (['&', '*', '!', '~', '++', '--'].includes(prev) && word.test(part)) ||
      (['+', '-'].includes(prev) && (word.test(part) || /^[0-9]/.test(part))));
    const joined = unary || [')', ']', ',', ';', '['].includes(part) ||
      ['(', '[', '->'].includes(prev) ||
      (part === '(' && (word.test(prev) || prev === ')') && !controls.has(prev)) ||
      (['.', '->'].includes(part) && (word.test(prev) || prev === ')' || prev === ']')) ||
      (prev === '.' && word.test(part)) ||
      (prev === '*' && ['struct', 'union'].includes(tokens[i - 3]) && word.test(part) && part !== 'const');
    line += (line && !joined ? ' ' : '') + part;

    if (part === '{') {
      flush();
      depth++;
    } else if (part === ',' && top === '}') {
      flush();
    } else if (part === ';' && (!top || top === '}')) {
      flush();
      if (!top && next) lines.push('');
    } else if (part === '}' && next && ![';', ',', ')', ']', '.', '->', 'else', 'while'].includes(next)) {
      flush();
      if (!stack.length) lines.push('');
    }
  }
  if (stack.length) return raw;
  flush();
  return lines.join('\n');
}

module.exports = { formatExpansion };
