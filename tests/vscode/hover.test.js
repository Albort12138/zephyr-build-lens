// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerBuildHover } = require('../../extensions/vscode/src/hover');
const { renderBuildHover, fields } = require('../../extensions/vscode/src/hover-content');
const { documentHash } = require('../../extensions/vscode/src/query');

function fixture() {
  const object = (type, value) => ({ value: { type, kind: 'struct', fields: value } });
  const scalar = { kind: 'scalar', value: -1, value_hex: '0xffffffff', signed_value: '-1' };
  return {
    snapshot_id: 'snapshot-one', snapshot_path: '/one/snapshot.json',
    build: { board: 'board-one', directory: '/build/one', source_correspondence: 'unverified_legacy_build' },
    identity: { application: '/sample/one', snapshot_created_at: '2026-11-17' },
    freshness: { status: 'stale' }, comparison: { status: 'unavailable' }, precision: 'candidate',
    selection: { macro: { name: 'PARENT_DEFINE' } },
    devices: [{ id: '/pmu', symbol: '__device_dts_ord_1', node: { labels: ['pmu'], path: '/pmu' } }],
    objects: { config_0: object('const config', { min_uv: scalar }),
      __device_dts_ord_1: object('const device', { config: { kind: 'pointer', ref: 'config_0' } }) },
    generated_objects: ['config_0', '__device_dts_ord_1'],
    invocations: [{ arguments: { inst: '0' }, devices: ['/pmu'], generated_objects: ['config_0', '__device_dts_ord_1'],
      declaration_sequence: [{ kind: 'function', symbol: 'init_0', expanded: 'int init_0(void) { return 0; }', function: { symbol: 'init_0' } },
        { kind: 'object', symbol: 'config_0' }, { kind: 'object', symbol: '__device_dts_ord_1' }] }],
  };
}

function harness({ cancel = false, noSnapshot = false, queryBarrier, preview = false,
  inspectPresentation = 'hover', hoverEnabled = true } = {}) {
  let source = '#define PARENT_DEFINE(inst) \\\n static const int config_##inst = -1;\nPARENT_DEFINE(0)';
  const document = { uri: { scheme: 'file', fsPath: '/driver.c' }, getText: () => source,
    lineAt: line => ({ text: source.split('\n')[line] }) };
  const position = { line: 0, character: 12 };
  const editor = { document, selection: { start: position, end: position, active: position, isEmpty: true } };
  const model = fixture();
  let snapshot = { id: 'snapshot-one', inputs: { files: { '/shared.h': 'hash' } } };
  const calls = [], queries = [], registered = new Map(), changes = [], logs = [], opened = [];
  let provider;
  let visible = false;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    MarkdownString: class { constructor(value) { this.value = value; } },
    Hover: class { constructor(contents, range) { this.contents = [contents]; this.range = range; } },
    Range: class { constructor(...coordinates) { this.coordinates = coordinates; } },
    Selection: class { constructor(start, end) { this.start = start; this.end = end; this.isEmpty = start === end; } },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (key, value) =>
      ({ 'inspect.presentation': inspectPresentation, 'hover.enabled': hoverEnabled })[key] ?? value }),
      onDidChangeTextDocument: fn => { changes.push(fn); return disposable(); } },
    window: { activeTextEditor: editor, visibleTextEditors: [editor], showErrorMessage: value => calls.push(['error', value]) },
    commands: { registerCommand: (name, handler) => { registered.set(name, handler); return disposable(); },
      executeCommand: async (name, args) => {
        calls.push([name, args]);
        if (name === 'editor.action.hideHover') visible = false;
        if (name === 'editor.action.showHover' && !visible) {
          visible = true;
          await provider.provideHover(document, position, { isCancellationRequested: cancel });
        }
      } },
    languages: { registerHoverProvider: (_, value) => { provider = value; return disposable(); } },
  };
  const controller = registerBuildHover({ vscode, context: { subscriptions: [] }, output: { appendLine(value) { logs.push(value); } },
    openDetails: async request => { opened.push(request); return { presentation: 'details' }; },
    readSnapshot: async () => snapshot,
    query: async (doc, selection, options) => {
      queries.push({ doc, selection, options });
      if (preview && options?.onPreview) {
        const provisional = JSON.parse(JSON.stringify(model));
        provisional.preview = { phase: 'cached' };
        provisional.freshness = { status: 'pending' };
        provisional.precision = 'previous_query_candidate_pending_validation';
        await options.onPreview({ model: provisional, snapshot, snapshotPath: model.snapshot_path, hash: documentHash(doc) });
      }
      if (queryBarrier) await queryBarrier;
      if (noSnapshot) return;
      return { model, snapshot, snapshotPath: model.snapshot_path, hash: documentHash(doc) };
    } });
  return { controller, registered, calls, queries, model, provider, document, position, editor, vscode, logs, opened,
    edit(path = '/driver.c') { if (path === '/driver.c') source += '\n// edit'; changes.forEach(fn => fn({ document: { uri: { fsPath: path } } })); },
    swapSnapshot() { snapshot = { ...snapshot, id: 'snapshot-two' }; } };
}

test('hover separates DTS containment from typed object references and preserves emission order', () => {
  const value = renderBuildHover(fixture(), 'token');
  assert.ok(value.indexOf('fn  init_0') < value.indexOf('obj  config_0'));
  assert.ok(value.includes('0xffffffff (signed -1)'));
  assert.ok(value.includes('/pmu (pmu)'));
  assert.ok(value.includes('config → config_0 [const config]'));
  assert.ok(value.includes('snapshot-one'));
  assert.ok(value.includes('No baseline'));
  assert.ok(value.includes('Source unverified'));
  assert.ok(value.includes('not a permanent pin'));
  assert.ok(value.includes('Functions · current source'));
});

test('ELF pointer arrays render references rather than an empty unknown object', () => {
  assert.match(fields({ kind: 'array', items: [{ kind: 'pointer', ref: '__device_dts_ord_1' }] }), /&__device_dts_ord_1/);
});

test('native hover leads with the invocation, evidence state and Details in both locales', () => {
  const model = fixture();
  model.freshness.build_graph_state = 'started_or_unfinished';
  model.editor_inputs_changed = true;
  for (const [locale, state, action, signed] of [
    ['en', 'Showing the previous build', 'Details', 'signed'],
    ['zh-cn', '显示上一次构建的快照', '详情', '有符号'],
  ]) {
    const markdown = renderBuildHover(model, 'token', locale);
    assert.ok(markdown.startsWith('**PARENT\\_DEFINE\\(0\\)**'));
    const details = markdown.indexOf('[' + action + '](command:devicePreview.openDetails');
    assert.ok(markdown.indexOf(state) > 0 && details > markdown.indexOf(state));
    assert.ok(markdown.indexOf('0xffffffff (' + signed + ' -1)') > details);
    assert.ok(markdown.indexOf('0xffffffff') < markdown.indexOf('obj  config_0'));
  }
});

test('untrusted snapshot text and code cannot introduce executable command links', () => {
  const model = fixture();
  model.selection.macro.name = '[bad](command:evil) <img src=x>';
  model.invocations[0].declaration_sequence[0].expanded = '```\n[bad](command:evil)';
  const value = renderBuildHover(model, 'safe');
  assert.ok(value.includes('\\[bad\\]\\(command:evil\\)'));
  assert.ok(value.includes('````c\n```\n[bad](command:evil)\n````'));
});

test('Preview queries once and shows the native hover without opening an editor or native panel', async () => {
  const host = harness();
  const result = await host.registered.get('devicePreview.previewSelection')();
  assert.equal(result.presentation, 'hover');
  assert.equal(host.queries.length, 1);
  assert.equal(host.queries[0].options.interactive, true);
  assert.ok(host.calls.every(([name]) => ['setContext', 'editor.action.hideHover', 'editor.action.showHover'].includes(name)), 'Only native Hover commands and scoped context are used');
  assert.ok(host.calls.filter(([name]) => name === 'editor.action.showHover').every(([, args]) => args.focus === 'autoFocusImmediately'));
  const hover = host.controller.getLastHover();
  assert.ok(hover.contents[0].value.includes('0xffffffff'));
  assert.equal(hover.contents[0].supportHtml, false);
  assert.ok(!hover.contents[0].isTrusted.enabledCommands.includes('evil'));
  const pin = await host.registered.get('devicePreview.focusBuildHover')(hover.token);
  assert.deepEqual(pin, { focused: true, permanentPin: false });
  assert.equal(host.queries.length, 1, 'Focusing retains the existing card without reparsing or changing its anchor');
  assert.equal(host.calls.at(-1)[0], 'editor.action.showHover');
});

test('Details mode opens the palette selection without starting a native Hover or a duplicate query', async () => {
  const host = harness({ inspectPresentation: 'details', hoverEnabled: false });
  assert.equal((await host.registered.get('devicePreview.previewSelection')()).presentation, 'details');
  assert.equal(host.opened.length, 1);
  assert.equal(host.opened[0].document, host.document);
  assert.equal(host.opened[0].selection, host.editor.selection);
  assert.equal(host.opened[0].hash, documentHash(host.document));
  assert.equal(host.queries.length, 0);
  assert.equal(host.calls.filter(([name]) => name === 'editor.action.showHover').length, 0);
  assert.equal(host.controller.getLastHover(), undefined);
});

for (const exposed of [true, false]) {
  test(`Details context action captures the actual provider selection with editor exposed=${exposed}`, async () => {
    const host = harness({ inspectPresentation: 'details', hoverEnabled: false });
    if (!exposed) {
      host.vscode.window.activeTextEditor = undefined;
      host.vscode.window.visibleTextEditors = [];
    }
    assert.equal((await host.registered.get('devicePreview.previewSelection')(host.document.uri)).presentation, 'details');
    assert.equal(host.opened.length, 1);
    assert.equal(host.opened[0].document, host.document);
    assert.equal(host.opened[0].selection.start.line, host.position.line);
    assert.equal(host.queries.length, 0);
    assert.equal(host.controller.getLastHover(), undefined);
    assert.equal(host.calls.filter(([name]) => name === 'editor.action.showHover').length, 1);
    // The same native command can now invoke a fresh capture, without a leaked intent.
    await host.registered.get('devicePreview.previewSelection')(host.document.uri);
    assert.equal(host.opened.length, 2);
  });
}

test('Details mode follows the captured resource setting when no editor or URI is available', async () => {
  const host = harness({ hoverEnabled: false });
  host.vscode.window.activeTextEditor = undefined;
  host.vscode.workspace.getConfiguration = (_, uri) => ({ get: (key, fallback) =>
    key === 'inspect.presentation' ? uri === host.document.uri ? 'details' : 'hover' : fallback });
  assert.equal((await host.registered.get('devicePreview.previewSelection')()).presentation, 'details');
  assert.equal(host.opened[0].document, host.document);
  assert.equal(host.queries.length, 0);
});

test('passive hover does not query macro bodies or prompt for missing snapshots', async () => {
  const host = harness({ noSnapshot: true });
  await host.provider.provideHover(host.document, { line: 1, character: 3 }, { isCancellationRequested: false });
  assert.equal(host.queries.length, 0);
  const hover = await host.provider.provideHover(host.document, host.position, { isCancellationRequested: false });
  assert.ok(hover.contents[0].value.includes('Choose a build snapshot'));
  assert.equal(host.queries[0].options, undefined);
  assert.equal(host.calls.length, 0);
});

test('cancelled passive queries produce no hover', async () => {
  const host = harness();
  const hover = await host.provider.provideHover(host.document, host.position, { isCancellationRequested: true });
  assert.equal(hover, undefined);
});

test('source changes dismiss saved hover and invalidate its command token', async () => {
  const host = harness();
  await host.registered.get('devicePreview.previewSelection')();
  const token = host.controller.getLastHover().token;
  host.edit();
  assert.equal(host.controller.getRequest(token), undefined);
  assert.equal(host.controller.getLastHover(), undefined);
  assert.equal(host.calls.at(-1)[0], 'editor.action.hideHover');
  const count = host.calls.length;
  await host.registered.get('devicePreview.focusBuildHover')(token);
  assert.equal(host.calls.length, count);
});

test('a replaced snapshot cannot be silently retained by the focus action', async () => {
  const host = harness();
  await host.registered.get('devicePreview.previewSelection')();
  const token = host.controller.getLastHover().token;
  host.swapSnapshot();
  await host.registered.get('devicePreview.focusBuildHover')(token);
  assert.match(host.calls.at(-1)[1], /Snapshot replaced/);
});

test('expression helpers retain confirmed initializer values even after static assertions', () => {
  const model = fixture();
  model.invocations = [0, 1, 2].map(id => ({ id, expanded: '_Static_assert(1);', context: { kind: 'static_assert' } }));
  model.invocations.push({ id: 3, devices: ['/pmu'], context: { kind: 'initializer', object: 'config_0',
    field: ['dcdc', 'pwm_mask'], elf_value: { kind: 'scalar', value_hex: '0x00600000' } } });
  const value = renderBuildHover(model, 'token');
  assert.ok(value.includes('dcdc.pwm_mask'));
  assert.ok(value.includes('0x00600000'));
  assert.ok(value.includes('/pmu (pmu)'));
});

test('DTS hover follows saved config/data/API references to actual object fields', () => {
  const model = fixture();
  model.invocations = [];
  model.devices[0].config = { ref: 'config_0', kind: 'pointer' };
  model.objects.__device_dts_ord_1.value.fields.data = { kind: 'pointer', null: true };
  const value = renderBuildHover(model, 'token');
  assert.ok(value.includes('config → config_0'));
  assert.ok(value.includes('0xffffffff'));
  assert.ok(value.includes('data = NULL'));
});


test('explicit Inspect opens a focused loading card before the slow query completes', async () => {
  let finish;
  const barrier = new Promise(resolve => { finish = resolve; });
  const host = harness({ queryBarrier: barrier });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.ok(host.calls.some(([name]) => name === 'editor.action.showHover'), 'Card must open while artifact query is pending');
    assert.match(host.controller.getLastHover().contents[0].value, /Resolving build output/);
  } finally { finish(); await pending; }
  assert.ok(host.controller.getLastHover().model);
});

test('explicit macro card covers the definition and is focused after provider content arrives', async () => {
  const host = harness(); host.model.selection.macro.start = 1; host.model.selection.macro.end = 2;
  await host.registered.get('devicePreview.previewSelection')();
  assert.deepEqual(host.controller.getLastHover().range.coordinates, [0, 0, 1, host.document.lineAt(1).text.length]);
  assert.equal(host.controller.getLastHover().focused, true);
});

test('dismissing an in-flight Inspect cannot reopen the card on late completion', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  await host.registered.get('devicePreview.dismissBuildHover')();
  const count = host.calls.length;
  finish(); await pending;
  assert.equal(host.controller.getLastHover(), undefined);
  assert.equal(host.calls.slice(count).filter(([name]) => name === 'editor.action.showHover').length, 0);
});


test('moving the source selection during a query does not attach old results to the new cursor', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  host.editor.selection = { start: { line: 2, character: 0 }, end: { line: 2, character: 0 }, isEmpty: true };
  finish(); await pending;
  assert.equal(host.controller.getLastHover(), undefined);
});

test('a late passive result cannot replace the explicitly opened card', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const passive = host.provider.provideHover(host.document, host.position, { isCancellationRequested: false });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  finish();
  assert.equal(await passive, undefined);
  await pending;
  assert.equal(host.controller.getLastHover().focused, true);
});


test('Inspect shows provisional saved output while validation runs, then replaces the card', async () => {
  let finish;
  const host = harness({ preview: true, queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  try {
    const hover = host.controller.getLastHover();
    assert.equal(hover.model?.freshness.status, 'pending');
    assert.match(hover.contents[0].value, /Revalidating current inputs/);
    assert.match(hover.contents[0].value, /Previous macro expansion/);
    assert.ok(hover.contents[0].value.includes('0xffffffff'));
    assert.ok(!hover.contents[0].value.includes('command:devicePreview.openDetails'));
    assert.ok(!hover.contents[0].value.includes('Functions · current source'));
  } finally { finish(); await pending; }
  const final = host.controller.getLastHover();
  assert.equal(final.model.preview, undefined);
  assert.ok(final.contents[0].value.includes('command:devicePreview.openDetails'));
});

test('closing a provisional card cannot reopen it when verification finishes', async () => {
  let finish;
  const host = harness({ preview: true, queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  await host.registered.get('devicePreview.dismissBuildHover')();
  const count = host.calls.length;
  finish(); await pending;
  assert.equal(host.controller.getLastHover(), undefined);
  assert.equal(host.calls.slice(count).filter(([name]) => name === 'editor.action.showHover').length, 0);
});

test('editing a recorded header immediately dismisses the provisional card', async () => {
  let finish;
  const host = harness({ preview: true, queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')();
  await new Promise(resolve => setImmediate(resolve));
  host.edit('/shared.h');
  assert.equal(host.controller.getLastHover(), undefined);
  finish(); await pending;
  assert.equal(host.controller.getLastHover(), undefined);
});

test('multi-diff hover uses the provider document even when no TextEditor is exposed', async () => {
  const host = harness();
  host.vscode.window.visibleTextEditors = [];
  host.vscode.window.activeTextEditor = undefined;
  const hover = await host.provider.provideHover(host.document, host.position, { isCancellationRequested: false });
  assert.ok(hover, 'Provider document and position are sufficient for a passive hover');
  assert.equal(host.queries.length, 1);
  assert.equal(host.queries[0].doc, host.document);
  const record = host.controller.getRequest(host.controller.getLastHover().token);
  assert.equal(record.document, host.document);
});

test('multi-diff hover never substitutes an unrelated active editor document', async () => {
  const host = harness();
  const unrelated = { document: { uri: { scheme: 'file', fsPath: '/unrelated.c' }, getText: () => 'other' } };
  host.vscode.window.visibleTextEditors = [unrelated];
  host.vscode.window.activeTextEditor = unrelated;
  const hover = await host.provider.provideHover(host.document, host.position, { isCancellationRequested: false });
  assert.ok(hover);
  assert.equal(host.queries[0].doc, host.document);
});

for (const active of [false, true]) {
  test(`context-menu Inspect captures its provider position with ${active ? 'unrelated' : 'no'} active editor`, async () => {
    const host = harness();
    host.vscode.window.visibleTextEditors = [];
    host.vscode.window.activeTextEditor = active ? { ...host.editor,
      document: { uri: { scheme: 'file', fsPath: '/other-driver.c' }, getText: () => '#define OTHER(n) n' } } : undefined;
    const result = await host.registered.get('devicePreview.previewSelection')(host.document.uri);
    assert.equal(result?.presentation, 'hover');
    assert.equal(host.queries.length, 1);
    assert.equal(host.queries[0].doc, host.document);
    assert.equal(host.queries[0].selection.start.line, host.position.line);
  });
}

test('context-menu Inspect preserves an active selection containing the provider position', async () => {
  const host = harness();
  host.editor.selection.contains = position => position === host.position;
  await host.registered.get('devicePreview.previewSelection')(host.document.uri);
  assert.equal(host.queries[0].selection, host.editor.selection);
});

test('a same-document editor at another cursor cannot cancel or redirect diff Inspect', async () => {
  const host = harness();
  host.editor.selection = { start: { line: 2, character: 0 }, end: { line: 2, character: 0 },
    contains: () => false };
  const result = await host.registered.get('devicePreview.previewSelection')(host.document.uri);
  assert.equal(result?.presentation, 'hover');
  assert.equal(host.queries[0].selection.start.line, 0);
});

test('a rejected native Hover command clears context and does not run a compiler query', async () => {
  const host = harness();
  const original = host.vscode.commands.executeCommand;
  host.vscode.commands.executeCommand = async (name, ...args) => {
    if (name === 'editor.action.showHover') throw new Error('Host editor unavailable');
    return original(name, ...args);
  };
  await host.registered.get('devicePreview.previewSelection')(host.document.uri);
  assert.equal(host.queries.length, 0);
  assert.equal(host.controller.getLastHover(), undefined);
  assert.ok(host.calls.some(([name, message]) => name === 'error' && message.includes('Host editor unavailable')));
  assert.deepEqual(host.calls.at(-1), ['setContext', 'devicePreview.inspectPending']);
});

test('cancelling provider-context capture never falls back to another URI', async () => {
  const host = harness();
  const pending = host.registered.get('devicePreview.previewSelection')({ scheme: 'file', fsPath: '/other.c' });
  await new Promise(resolve => setImmediate(resolve));
  await host.registered.get('devicePreview.dismissBuildHover')();
  await pending;
  assert.equal(host.queries.length, 0);
  assert.equal(host.controller.getLastHover(), undefined);
  assert.equal(host.calls.filter(([name]) => name === 'error').length, 0);
});

test('historical non-file diff documents never query current build output', async () => {
  const host = harness();
  const historical = { ...host.document, uri: { scheme: 'git', fsPath: '/driver.c' } };
  assert.equal(await host.provider.provideHover(historical, host.position, { isCancellationRequested: false }), undefined);
  await host.registered.get('devicePreview.previewSelection')(historical.uri);
  assert.equal(host.queries.length, 0);
  assert.match(host.calls.at(-1)[1], /modified diff side/);
});

test('a captured diff target survives an unrelated active-editor notification', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  host.editor.selection.contains = position => position === host.position;
  const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  host.vscode.window.activeTextEditor = { document: { uri: { scheme: 'file', fsPath: '/unrelated.c' } } };
  finish();
  assert.equal((await pending)?.presentation, 'hover');
  assert.equal(host.controller.getLastHover().document, host.document);
});

test('captured diff Inspect returns its final card through the original provider without reopening', async () => {
  const host = harness();
  const result = await host.registered.get('devicePreview.previewSelection')(host.document.uri);
  assert.equal(result.presentation, 'hover');
  assert.equal(host.calls.filter(([name]) => name === 'editor.action.showHover').length, 1);
  assert.equal(host.controller.getLastHover().loading, false);
  assert.match(host.controller.getLastHover().contents[0].value, /0xffffffff/);
});

test('a dismissed captured provider never reports that its final card was presented', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const cancellation = { isCancellationRequested: false };
  const original = host.vscode.commands.executeCommand;
  host.vscode.commands.executeCommand = (name, ...args) => name === 'editor.action.showHover'
    ? host.provider.provideHover(host.document, host.position, cancellation) : original(name, ...args);
  const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  cancellation.isCancellationRequested = true;
  finish();
  assert.equal((await pending).presentation, 'dismissed');
  assert.equal(host.controller.getLastHover(), undefined);
});

test('context Inspect recovers a cancelled provider in the same active source without querying again', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  host.editor.selection.contains = position => position === host.position;
  const cancellation = { isCancellationRequested: false };
  const original = host.vscode.commands.executeCommand;
  let first = true;
  host.vscode.commands.executeCommand = (name, ...args) => {
    if (name === 'editor.action.showHover' && first) {
      first = false;
      return host.provider.provideHover(host.document, host.position, cancellation);
    }
    return original(name, ...args);
  };
  const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  cancellation.isCancellationRequested = true;
  finish();
  assert.equal((await pending).presentation, 'hover');
  assert.equal(host.queries.length, 1);
  assert.equal(host.controller.getLastHover().loading, false);
  assert.match(host.controller.getLastHover().contents[0].value, /0xffffffff/);
});

for (const invalidate of ['dismiss', 'selection', 'editor']) {
  test(`cancelled context Inspect cannot reopen after ${invalidate} changes`, async () => {
    let finish;
    const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
    host.editor.selection.contains = position => position === host.position;
    const cancellation = { isCancellationRequested: false };
    const original = host.vscode.commands.executeCommand;
    let first = true;
    host.vscode.commands.executeCommand = (name, ...args) => {
      if (name === 'editor.action.showHover' && first) {
        first = false;
        return host.provider.provideHover(host.document, host.position, cancellation);
      }
      return original(name, ...args);
    };
    const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
    await new Promise(resolve => setImmediate(resolve));
    cancellation.isCancellationRequested = true;
    if (invalidate === 'dismiss') await host.registered.get('devicePreview.dismissBuildHover')();
    if (invalidate === 'selection') host.editor.selection = { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } };
    if (invalidate === 'editor') host.vscode.window.activeTextEditor = undefined;
    const count = host.calls.length;
    finish(); await pending;
    assert.equal(host.controller.getLastHover(), undefined);
    assert.equal(host.calls.slice(count).filter(([name]) => name === 'editor.action.showHover').length, 0);
  });
}

test('source edits release a captured provider without reviving stale content', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  host.edit();
  finish();
  await pending;
  assert.equal(host.controller.getLastHover(), undefined);
});


test('context Inspect diagnostics distinguish query success from cancelled provider delivery', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const cancellation = { isCancellationRequested: false };
  const original = host.vscode.commands.executeCommand;
  host.vscode.commands.executeCommand = (name, ...args) => name === 'editor.action.showHover'
    ? host.provider.provideHover(host.document, host.position, cancellation) : original(name, ...args);
  const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  cancellation.isCancellationRequested = true;
  finish();
  assert.equal((await pending).presentation, 'dismissed');
  const events = host.logs.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'inspect.result' && event.devices === 1));
  assert.ok(events.some(event => event.event === 'inspect.providerReturn' && event.cancelled === true));
  assert.ok(events.some(event => event.event === 'inspect.delivery' && event.providerReturned === false));
});

test('context Inspect diagnostics report provider return without asserting native visibility', async () => {
  const host = harness();
  await host.registered.get('devicePreview.previewSelection')(host.document.uri);
  const events = host.logs.filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'inspect.providerReturn' && event.cancelled === false));
  const delivery = events.find(event => event.event === 'inspect.delivery');
  assert.equal(delivery?.providerReturned, true);
  assert.equal(delivery.visible, undefined);
});

test('passive diagnostics identify cancellation after a successful query', async () => {
  let finish;
  const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
  const cancellation = { isCancellationRequested: false };
  const pending = host.provider.provideHover(host.document, host.position, cancellation);
  cancellation.isCancellationRequested = true;
  finish();
  assert.equal(await pending, undefined);
  const event = host.logs.filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    .find(event => event.event === 'hover.providerReturn');
  assert.equal(event?.cancelled, true);
  assert.equal(event?.hasContent, true);
});

for (const switchDuring of ['recovery-hide', 'recovery-show']) {
  test(`editor switch during ${switchDuring} cannot retarget the prepared hover`, async () => {
    let finish;
    const host = harness({ queryBarrier: new Promise(resolve => { finish = resolve; }) });
    host.editor.selection.contains = position => position === host.position;
    const otherView = { ...host.editor };
    const cancellation = { isCancellationRequested: false };
    const original = host.vscode.commands.executeCommand;
    let firstShow = true;
    let hides = 0;
    let switchedAt;
    host.vscode.commands.executeCommand = async (name, ...args) => {
      if (name === 'editor.action.showHover' && firstShow) {
        firstShow = false;
        return host.provider.provideHover(host.document, host.position, cancellation);
      }
      if (name === 'editor.action.hideHover') hides++;
      const result = await original(name, ...args);
      const switchNow = switchDuring === 'recovery-hide'
        ? name === 'editor.action.hideHover' && hides === 2
        : name === 'editor.action.showHover';
      if (switchNow && switchedAt === undefined) {
        host.vscode.window.activeTextEditor = otherView;
        switchedAt = host.calls.length;
      }
      return result;
    };
    const pending = host.registered.get('devicePreview.previewSelection')(host.document.uri);
    await new Promise(resolve => setImmediate(resolve));
    cancellation.isCancellationRequested = true;
    finish();
    await pending;
    assert.notEqual(switchedAt, undefined, 'The editor must switch at the selected await boundary');
    assert.equal(host.calls.slice(switchedAt).filter(([name]) => name === 'editor.action.showHover').length, 0,
      'No native Hover command may target the newly active view');
    assert.equal(host.controller.getLastHover(), undefined);
  });
}
