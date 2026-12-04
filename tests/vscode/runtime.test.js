// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectPython, resolveRuntime } = require('../../extensions/vscode/src/runtime');

test('Python 3.9 is rejected before importing the core, with an actionable version', async () => {
  await assert.rejects(inspectPython('xcode-python', async () => ({ stdout: JSON.stringify({ version: [3, 9, 6], pyelftools: false }) })), /Python 3.9.6.*3.12/);
});

test('recorded build Python is preferred over the system executable and dependencies checked', async () => {
  const calls = [];
  const snapshot = { build: { configuration: { Python3_EXECUTABLE: '/zephyr/venv/bin/python' } } };
  const result = await resolveRuntime(snapshot, undefined, async python => {
    calls.push(python); return { stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: true, executable: python }) };
  });
  assert.equal(result.command, '/zephyr/venv/bin/python');
  assert.deepEqual(calls, ['/zephyr/venv/bin/python']);
  await assert.rejects(inspectPython('bare-python', async () => ({ stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: false }) })), /pyelftools/);
});


test('Python without a version suffix is discovered for Windows-style installations', async () => {
  const calls = [];
  const runtime = await resolveRuntime({ build: { configuration: {} } }, undefined, async python => {
    calls.push(python);
    if (python !== 'python') throw new Error('not installed');
    return { stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: true }) };
  });
  assert.equal(runtime.command, 'python');
  assert.deepEqual(calls, ['python3.12', 'python3', 'python']);
});
