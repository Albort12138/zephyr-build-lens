// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

function host({ exists = true } = {}) {
  const log = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const sent = [];
  child.stdin.on('data', data => sent.push(JSON.parse(data.toString())));
  child.kill = () => child.emit('exit', null, 'SIGTERM');
  const module = { exports: {} };
  const context = vm.createContext({ module, __dirname: path.resolve(__dirname, '../../extensions/vscode/src'),
    process: { platform: 'darwin' }, setTimeout, clearTimeout,
    require(name) { if (name === './l10n') return require('../../extensions/vscode/src/l10n'); return name === 'node:fs' ? { existsSync: () => exists } : require(name); },
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../extensions/vscode/src/quicklook.js'), 'utf8'), context);
  return { child, log, sent,
    open: () => module.exports.createQuickLookPanel('Selection A', { appendLine: line => log.push(line) }, () => child),
    receive: value => child.stdout.write(JSON.stringify(value) + '\n') };
}

test('native protocol delivers render, source events, live updates and close without editor tabs', async () => {
  const h = host();
  const opening = h.open();
  h.receive({ type: 'host-ready', protocol: 1 });
  const panel = await opening;
  let closed = 0;
  panel.onDidDispose(() => closed++);
  const messages = [];
  panel.webview.onDidReceiveMessage(value => messages.push(value));
  panel.webview.html = '<h1>Device</h1>';
  assert.deepEqual(h.sent[0], { command: 'render', html: '<h1>Device</h1>', title: 'Selection A' });
  h.receive({ type: 'webview-message', value: { type: 'source', path: '/driver.c', line: 12 } });
  assert.equal(messages[0].path, '/driver.c');
  await panel.webview.postMessage({ type: 'source-selection', start: 12 });
  assert.equal(h.sent[1].value.start, 12);
  panel.title = 'Selection B';
  panel.webview.html = '<h1>Another device</h1>';
  assert.equal(h.sent[2].title, 'Selection B');
  panel.dispose();
  h.child.emit('exit', 0);
  assert.equal(closed, 1);
  assert.equal(panel.visible, false);
  assert.equal(h.sent.at(-1).command, 'close');
  assert.equal(await panel.webview.postMessage({ type: 'late' }), false);
});

test('early native process failure rejects opening instead of leaving a hanging preview', async () => {
  const h = host();
  const opening = h.open();
  h.child.emit('exit', 1);
  await assert.rejects(opening, /exited before becoming ready/);
});

test('native renderer termination disposes the visible surface and reports the cause', async () => {
  const h = host();
  const opening = h.open();
  h.receive({ type: 'host-ready', protocol: 1 });
  const panel = await opening;
  h.receive({ type: 'host-error', text: 'renderer terminated' });
  h.receive({ type: 'closed' });
  assert.equal(panel.visible, false);
  assert.match(h.log[0], /renderer terminated/);
});

test('a missing packaged helper produces an installation error before spawning', () => {
  const h = host({ exists: false });
  assert.throws(h.open, /helper is missing/);
});
