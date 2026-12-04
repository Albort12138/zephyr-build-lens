// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSelectionQuery } = require('../../extensions/vscode/src/query');

function harness({ modelId = 'one', editDuringQuery = false, configuredSnapshot = '/configured.json', savedSnapshot = '/saved.json', selectionBarrier } = {}) {
  let content = '#define CONFIG(inst) 1\n';
  const document = { uri: { scheme: 'file', fsPath: '/source.c' }, getText: () => content };
  const args = [], picks = [];
  const snapshot = { id: 'one', build: {}, inputs: { files: {} } };
  const query = createSelectionQuery({
    context: { workspaceState: { get: key => key === 'snapshot' ? savedSnapshot : undefined } },
    vscode: { workspace: { isTrusted: true, getConfiguration: () => ({ get: key => ({ snapshot: configuredSnapshot, pythonPath: '/python' })[key] }) },
      window: { withProgress: (_, run) => run() }, ProgressLocation: { Notification: 1 } },
    chooseSnapshot: async () => { picks.push('pick'); return '/chosen.json'; },
    corePath: () => '/core/cli.py', readSnapshot: async filename => { args.push(filename); return snapshot; },
    exec: async (python, argv) => {
      if (argv[0] === '-c') return { stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: true, executable: python }) };
      args.push(argv);
      if (selectionBarrier) await selectionBarrier;
      if (editDuringQuery) content += '/* changed */';
      return { stdout: JSON.stringify({ snapshot_id: modelId, devices: [] }) };
    },
  });
  return { query, document, picks, args, selection: { start: { line: 4 }, end: { line: 8, character: 0 }, isEmpty: false } };
}

test('selection query binds exact range/hash and explicit snapshot before configured or saved state', async () => {
  const host = harness();
  const result = await host.query(host.document, host.selection, { snapshotPath: '/explicit.json' });
  assert.equal(result.snapshotPath, '/explicit.json');
  const argv = host.args[1];
  assert.equal(argv[argv.indexOf('--end-line') + 1], '8', 'Selection trailing newline is excluded');
  assert.equal(argv[argv.indexOf('--document-sha256') + 1], result.hash);
  assert.equal(host.picks.length, 0);
});

test('automatic query without a snapshot does not open a picker or execute Python', async () => {
  const host = harness({ configuredSnapshot: '', savedSnapshot: '' });
  assert.equal(await host.query(host.document, host.selection), undefined);
  assert.equal(host.args.length, 0);
  assert.equal(host.picks.length, 0);
});

test('a document edit during the subprocess cannot present the returned model as current', async () => {
  const host = harness({ editDuringQuery: true });
  await assert.rejects(host.query(host.document, host.selection), /Source changed during the query/);
});

test('a snapshot replaced between initial read and CLI resolution is rejected', async () => {
  const host = harness({ modelId: 'two' });
  await assert.rejects(host.query(host.document, host.selection), /Snapshot replaced during the query/);
});


test('overlapping passive and explicit requests share one artifact subprocess', async () => {
  let finish;
  const host = harness({ selectionBarrier: new Promise(resolve => { finish = resolve; }) });
  const first = host.query(host.document, host.selection);
  const second = host.query(host.document, host.selection, { interactive: true });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(host.args.filter(Array.isArray).length, 1); }
  finally { finish(); await Promise.all([first, second]); }
  await host.query(host.document, host.selection);
  assert.equal(host.args.filter(Array.isArray).length, 2, 'Later queries revalidate real inputs instead of reusing a completed result');
});

function progressiveHarness() {
  let content = '#define MAKE(n) n\n';
  let snapshot = { id: 'one', build: { board: 'board', configuration: { APPLICATION_SOURCE_DIR: '/blinky' } },
    devices: [], objects: {}, inputs: { files: {} }, comparison: { status: 'unavailable' } };
  let finish, entered, calls = 0;
  let barrier = Promise.resolve();
  let began = Promise.resolve();
  let fail = false;
  const document = { uri: { scheme: 'file', fsPath: '/driver.c' }, getText: () => content };
  const query = createSelectionQuery({
    context: { workspaceState: { get() {} } }, corePath: () => '/core/cli.py',
    readSnapshot: async () => snapshot,
    vscode: { env: { language: 'en' }, workspace: { isTrusted: true,
      getConfiguration: () => ({ get: (key, fallback) => key === 'snapshot' ? '/snapshot.json' : fallback }) },
      window: { withProgress: (_, run) => run() }, ProgressLocation: { Notification: 1 } },
    exec: async (python, argv) => {
      if (argv[0] === '-c') return { stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: true, executable: python }) };
      calls += 1; entered?.(); await barrier;
      if (fail) throw new Error('compiler failed');
      return { stdout: JSON.stringify({ snapshot_id: snapshot.id, build: snapshot.build, devices: [],
        selection: { macro: { name: 'MAKE' } }, objects: {}, invocations: [],
        freshness: { status: 'unchanged_since_extraction', checked_at: 'old-check' },
        precision: 'compiler_instrumented_emitted_tokens', warnings: [], macro_trace: { tokens_match: true } }) };
    },
  });
  return { query, document, selection: { start: { line: 0 }, end: { line: 0, character: 1 }, isEmpty: false },
    block() { barrier = new Promise(resolve => { finish = resolve; }); began = new Promise(resolve => { entered = resolve; }); },
    entered: () => began, finish: () => finish(), calls: () => calls,
    edit() { content += '//changed'; }, fail() { fail = true; },
    replace() { snapshot = { ...snapshot, id: 'two' }; },
  };
}

test('first Inspect publishes only saved-build context before the compiler finishes', async () => {
  const host = progressiveHarness(); host.block();
  const previews = [];
  const pending = host.query(host.document, host.selection, { onPreview: value => previews.push(value) });
  await host.entered();
  try {
    assert.equal(previews.length, 1);
    assert.equal(previews[0].model.preview.phase, 'snapshot');
    assert.equal(previews[0].model.freshness.status, 'pending');
    assert.deepEqual(previews[0].model.devices, [], 'No selection association has been established');
    assert.equal(previews[0].model.build.board, 'board');
  } finally { host.finish(); await pending; }
});

test('repeat Inspect publishes a detached pending result and still performs full revalidation', async () => {
  const host = progressiveHarness();
  const original = await host.query(host.document, host.selection);
  host.block();
  let preview;
  const pending = host.query(host.document, host.selection, { onPreview: value => { preview = value; } });
  await host.entered();
  try {
    assert.equal(preview.model.preview.phase, 'cached');
    assert.equal(preview.model.freshness.status, 'pending');
    assert.match(preview.model.precision, /candidate/);
    assert.equal(preview.model.macro_trace.tokens_match, null);
    assert.equal(preview.model.freshness.checked_at, undefined);
    preview.model.selection.macro.name = 'mutated';
    assert.equal(original.model.selection.macro.name, 'MAKE');
    assert.equal(host.calls(), 2);
  } finally { host.finish(); }
  const result = await pending;
  assert.equal(result.model.freshness.status, 'unchanged_since_extraction');
  assert.equal(result.model.selection.macro.name, 'MAKE');
});

test('edited source and replacement snapshots do not reuse a previous selection mapping', async () => {
  const host = progressiveHarness();
  await host.query(host.document, host.selection);
  host.edit();
  const phases = [];
  await host.query(host.document, host.selection, { onPreview: value => phases.push(value.model.preview.phase) });
  host.replace();
  await host.query(host.document, host.selection, { onPreview: value => phases.push(value.model.preview.phase) });
  assert.deepEqual(phases, ['snapshot', 'snapshot']);
});

test('failed revalidation does not turn a pending preview into a verified result', async () => {
  const host = progressiveHarness();
  await host.query(host.document, host.selection);
  host.fail();
  let preview;
  await assert.rejects(host.query(host.document, host.selection, { onPreview: value => { preview = value; } }), /compiler failed/);
  assert.equal(preview.model.freshness.status, 'pending');
});
