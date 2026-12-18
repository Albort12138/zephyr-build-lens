// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function extensionHarness({ scheme = 'file', ambiguous = false, presentation = 'floating', floating = true, failMove = false, remoteName, platform = 'darwin', retainedRequest,
  inspectPresentation = 'hover', hoverEnabled = true, queryBarrier } = {}) {
  const commands = new Map();
  const calls = [];
  const messages = [];
  const documentChanges = [], timers = [], panelMessages = [];
  const node = { id: '/soc/rail', state: 'not_instantiated_in_elf', symbol: null, objects: [],
    node: { path: '/soc/rail', labels: ['rail'], sources: [], properties: {} } };
  const snapshot = { schema: 'zephyr-device-preview/1', devices: [node], objects: {},
    build: { directory: '/build', board: 'fixture' }, inputs: { files: {} } };
  const model = { kind: 'dts_node', selected_path: node.id, selection: { file: '/app.overlay', start: 1, end: 1 },
    devices: [node], all_devices: [node], objects: {}, build: snapshot.build,
    warnings: [], freshness: {}, comparison: { status: 'unavailable' }, expansions: [] };
  let panel;
  let panelCount = 0;
  const executed = [];
  let receive;
  let sourceShown = false;
  let hoverProvider;
  let providerCompleted = false;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    env: { remoteName },
    languages: { registerHoverProvider: (_, value) => { hoverProvider = value; return disposable(); } },
    Uri: { file: filename => ({ scheme: 'file', fsPath: filename }) },
    commands: {
      registerCommand(name, handler) { commands.set(name, handler); return disposable(); },
      getCommands: async () => floating ? ['workbench.action.moveEditorToNewWindow'] : [],
      async executeCommand(name) {
        if (name === 'setContext') return;
        executed.push(name);
        if (name === 'editor.action.showHover') {
          const result = await hoverProvider.provideHover(vscode.window.activeTextEditor.document,
            vscode.window.activeTextEditor.selection.start, { isCancellationRequested: false });
          providerCompleted = true;
          return result;
        }
        if (failMove) throw new Error('move denied');
      },
    },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: key => ({ snapshot: path.resolve('/snapshot.json'), pythonPath: 'python', presentation,
      'inspect.presentation': inspectPresentation, 'hover.enabled': hoverEnabled })[key] }),
      onDidChangeTextDocument: callback => { documentChanges.push(callback); return disposable(); },
      textDocuments: [],
      openTextDocument: async () => ({ lineCount: 20 }),
    },
    Selection: class { constructor(...args) { this.coordinates = args; } },
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    ViewColumn: { Active: -1, Beside: 2 }, ProgressLocation: { Notification: 1 },
    window: {
      activeTextEditor: { document: { uri: { scheme, fsPath: '/app.overlay' }, getText: () => '&rail {};'},
        selection: { start: { line: 0 }, end: { line: 0, character: 9 }, isEmpty: false } },
      visibleTextEditors: [],
      showTextDocument: () => { sourceShown = true; },
      onDidChangeTextEditorSelection: disposable,
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      withProgress: (_, run) => run(),
      showInformationMessage: message => messages.push(message),
      showErrorMessage: message => messages.push(message),
      showQuickPick: async items => items[0],
      createWebviewPanel(type, title, column) {
        panelCount++;
        const onDispose = [];
        panel = { type, title, column, visible: true, disposed: false, revealed: [],
          reveal(...args) { this.revealed.push(args); },
          dispose() { this.disposed = true; onDispose.forEach(fn => fn()); },
          webview: { postMessage: async value => { panelMessages.push(value); },
            onDidReceiveMessage(fn) { receive = fn; return disposable(); } }, onDidDispose(fn) { onDispose.push(fn); } };
        return panel;
      },
    },
  };
  vscode.window.visibleTextEditors = [vscode.window.activeTextEditor];
  vscode.window.activeTextEditor.revealRange = range => { vscode.window.activeTextEditor.revealedRange = range; };
  const module = { exports: {} };
  const context = vm.createContext({ module, __dirname: path.resolve(__dirname, '../../extensions/vscode/src'),
    process: { ...process, platform }, setInterval: callback => { timers.push(callback); return 1; }, clearInterval() {},
    require(name) {
      if (name === 'vscode') return vscode;
      if (name === 'node:fs/promises') return { readFile: async () => JSON.stringify(snapshot) };
      if (name === 'node:util') return { promisify: () => async (python, args) => {
        if (args[0] === '-c') return { stdout: JSON.stringify({ version: [3, 12, 9], pyelftools: true, executable: python }) };
        calls.push({ python, args });
        if (args[1] === 'selection' && queryBarrier) await queryBarrier;
        if (args[1] === 'verify') return { stdout: JSON.stringify({ status: 'unchanged_since_extraction' }) };
        if (ambiguous && calls.length === 1) throw Object.assign(new Error('ambiguous'), { stderr: 'pass --node-path explicitly' });
        return { stdout: JSON.stringify(model) };
      } };
      if (name === './quicklook') return {
        createQuickLookPanel: async title => vscode.window.createWebviewPanel('native', title, undefined),
      };
      if (name === './l10n') return require('../../extensions/vscode/src/l10n');
      if (name === './build-integration') return require('../../extensions/vscode/src/build-integration');
      if (name === './query') return require('../../extensions/vscode/src/query');
      if (name === './hover') return retainedRequest ? { registerBuildHover: () => ({ getRequest: () => retainedRequest }) } : require('../../extensions/vscode/src/hover');
      if (name === './runtime') return require('../../extensions/vscode/src/runtime');
      if (name === './path-identity') return require('../../extensions/vscode/src/path-identity');
      if (name === './render') return require('../../extensions/vscode/src/render');
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../../extensions/vscode/src/extension.js'), 'utf8'), context);
  const api = module.exports.activate({ subscriptions: [], workspaceState: { get() {} } });
  return { commands, calls, messages, executed, panel: () => panel, panelCount: () => panelCount, receive: value => receive(value),
    sourceShown: () => sourceShown, editor: vscode.window.activeTextEditor, vscode, snapshot, model, panelMessages,
    change: document => documentChanges.forEach(callback => callback({ document })),
    verify: () => timers.at(-1)(), api, providerCompleted: () => providerCompleted };
}

test('retained Hover links focus only device paths and objects present in the refreshed model', async () => {
  const document = { uri: { scheme: 'file', fsPath: '/selected-driver.c' }, getText: () => '#define MAKE(n) n' };
  const request = { document, selection: { start: { line: 0 }, end: { line: 0, character: 1 } },
    hash: require('../../extensions/vscode/src/query').documentHash(document), snapshotPath: '/snapshot.json' };
  for (const valid of [true, false]) {
    const host = extensionHarness({ retainedRequest: request });
    host.model.objects.device = { symbol: 'device', value: { kind: 'struct', fields: {} } };
    await host.commands.get('devicePreview.openDetails')('retained-token',
      { path: valid ? '/soc/rail' : '/outside', object: valid ? 'device' : 'outside' });
    const shown = host.api.getLastPreview().model;
    assert.equal(shown.focus_path, valid ? '/soc/rail' : undefined);
    assert.equal(shown.focus_object, valid ? 'device' : undefined);
  }
});

test('DTS selection opens a floating window through the documented command', async () => {
  const host = extensionHarness();
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.equal(result.node, '/soc/rail');
  assert.equal(result.error, undefined);
  assert.equal(host.calls.length, 1);
  assert.ok(host.calls[0].args.includes('/app.overlay'));
  assert.equal(host.panel().title, 'Zephyr Build Lens · /soc/rail');
  assert.equal(host.panel().column, 2);
  assert.deepEqual(host.executed, ['workbench.action.moveEditorToNewWindow']);
});

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`Inspect opens Details directly with automatic Hover disabled on ${platform}`, async () => {
    const host = extensionHarness({ inspectPresentation: 'details', hoverEnabled: false,
      presentation: 'editor', platform });
    const result = await host.commands.get('devicePreview.previewSelection')();
    assert.equal(result.node, '/soc/rail');
    assert.equal(host.panelCount(), 1);
    assert.equal(host.calls.length, 1);
    assert.equal(host.calls[0].args[1], 'selection');
    assert.equal(host.executed.includes('editor.action.showHover'), false);
    assert.equal(host.panel().column, host.vscode.ViewColumn.Beside);
  });
}

test('context Details completes its capture provider before the artifact query returns', async () => {
  let finish;
  const host = extensionHarness({ inspectPresentation: 'details', hoverEnabled: false,
    presentation: 'editor', queryBarrier: new Promise(resolve => { finish = resolve; }) });
  host.editor.selection.contains = () => true;
  const pending = host.commands.get('devicePreview.previewSelection')(host.editor.document.uri);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(host.providerCompleted(), true);
    assert.equal(host.api.getLastHover(), undefined);
    assert.equal(host.calls.length, 1);
    assert.equal(host.panelCount(), 0);
  } finally { finish(); }
  assert.equal((await pending).node, '/soc/rail');
  assert.equal(host.panelCount(), 1);
  assert.equal(host.calls.length, 1);
});

test('Details verification checks source and shared-header buffers as well as disk status', async () => {
  const host = extensionHarness();
  let header = 'original header';
  const shared = { uri: { scheme: 'file', fsPath: '/shared.h' }, getText: () => header };
  host.snapshot.inputs.files['/shared.h'] = require('node:crypto').createHash('sha256').update(header).digest('hex');
  host.vscode.workspace.textDocuments.push(shared);
  await host.commands.get('devicePreview.openDetails')();
  const original = host.editor.document.getText;
  host.editor.document.getText = () => '&rail { changed; };';
  host.change(host.editor.document);
  await host.verify();
  assert.equal(host.panelMessages.at(-1).editor_inputs_changed, true);
  host.editor.document.getText = original;
  header = 'unsaved shared-header edit';
  host.change(shared);
  await host.verify();
  assert.equal(host.panelMessages.at(-1).editor_inputs_changed, true);
  header = 'original header';
  host.change(shared);
  await host.verify();
  assert.equal(host.panelMessages.at(-1).editor_inputs_changed, false);
});

test('ambiguous DTS selections require explicit saved-node choice', async () => {
  const host = extensionHarness({ ambiguous: true });
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.equal(result.node, '/soc/rail');
  assert.equal(host.calls.length, 2);
  assert.deepEqual(Array.from(host.calls[1].args.slice(-2)), ['--node-path', '/soc/rail']);
});

test('historical virtual documents explain the baseline requirement without invoking extraction', async () => {
  const host = extensionHarness({ scheme: 'git' });
  await host.commands.get('devicePreview.openDetails')();
  assert.equal(host.calls.length, 0);
  assert.ok(host.messages[0].includes('baseline snapshot'));
});


test('another selection reuses the floating preview and Close disposes it', async () => {
  const host = extensionHarness();
  await host.commands.get('devicePreview.openDetails')();
  const panel = host.panel();
  await host.commands.get('devicePreview.openDetails')();
  assert.equal(host.panelCount(), 1);
  assert.equal(host.executed.length, 1);
  assert.equal(panel.revealed[0][1], true);
  await host.commands.get('devicePreview.closePreview')();
  assert.equal(panel.disposed, true);
  await host.commands.get('devicePreview.openDetails')();
  assert.equal(host.panelCount(), 2);
});

test('unsupported hosts do not silently create an editor tab', async () => {
  const host = extensionHarness({ floating: false });
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.match(result.error, /does not support floating/);
  assert.equal(host.panelCount(), 0);
});

test('failed window transfer closes the temporary panel and reports failure', async () => {
  const host = extensionHarness({ failMove: true });
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.match(result.error, /move denied/);
  assert.equal(host.panel().disposed, true);
});

test('explicit editor presentation preserves the adjacent-tab option', async () => {
  const host = extensionHarness({ presentation: 'editor', floating: false });
  await host.commands.get('devicePreview.openDetails')();
  assert.equal(host.panel().column, 2);
  assert.equal(host.executed.length, 0);
});


test('Quick Look uses the native surface without an editor-window transfer', async () => {
  const host = extensionHarness({ presentation: 'quickLook', floating: false });
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.equal(result.error, undefined);
  assert.equal(host.panel().type, 'native');
  assert.equal(host.panel().column, undefined);
  assert.equal(host.executed.length, 0);
});

test('remote workspaces explicitly reject the local native panel', async () => {
  const host = extensionHarness({ presentation: 'quickLook', remoteName: 'ssh-remote' });
  const result = await host.commands.get('devicePreview.openDetails')();
  assert.match(result.error, /requires local macOS/);
  assert.equal(host.panelCount(), 0);
});


test('source links in Quick Look locate the existing diff without opening a source tab', async () => {
  const host = extensionHarness({ presentation: 'quickLook', floating: false });
  await host.commands.get('devicePreview.openDetails')();
  await host.receive({ type: 'source', path: '/app.overlay', line: 7 });
  assert.equal(host.sourceShown(), false);
  assert.equal(host.editor.selection.coordinates[0], 6);
  assert.equal(host.editor.revealedRange, host.editor.selection);
});

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`auto uses the portable floating surface on ${platform}, never the native helper`, async () => {
    const host = extensionHarness({ presentation: 'auto', platform });
    const result = await host.commands.get('devicePreview.openDetails')();
    assert.equal(result.error, undefined);
    assert.equal(host.panel().type, 'devicePreview.instances');
    assert.deepEqual(host.executed, ['workbench.action.moveEditorToNewWindow']);
  });
  test(`auto remains usable without floating-window support on ${platform}`, async () => {
    const host = extensionHarness({ presentation: 'auto', platform, floating: false });
    const result = await host.commands.get('devicePreview.openDetails')();
    assert.equal(result.error, undefined);
    assert.equal(host.panel().type, 'devicePreview.instances');
    assert.equal(host.executed.length, 0);
  });
}
test('explicit macOS feature is rejected before creating a panel on Windows and Linux', async () => {
  for (const platform of ['win32', 'linux']) {
    const host = extensionHarness({ presentation: 'quickLook', platform });
    const result = await host.commands.get('devicePreview.openDetails')();
    assert.match(result.error, /requires macOS/);
    assert.equal(host.panelCount(), 0);
  }
});


for (const active of [false, true]) {
  test(`Details uses a retained multi-diff document with ${active ? 'unrelated' : 'no'} active editor`, async () => {
    const document = { uri: { scheme: 'file', fsPath: '/selected-driver.c' }, getText: () => '#define MAKE(n) n' };
    const request = { document, selection: { start: { line: 0 }, end: { line: 0, character: 1 }, isEmpty: false },
      hash: require('../../extensions/vscode/src/query').documentHash(document), snapshotPath: '/snapshot.json' };
    const host = extensionHarness({ retainedRequest: request });
    if (!active) host.vscode.window.activeTextEditor = undefined;
    const result = await host.commands.get('devicePreview.openDetails')('retained-token');
    assert.ok(result);
    assert.equal(result.error, undefined);
    assert.equal(host.calls.length, 1);
    const args = host.calls[0].args;
    assert.equal(args[args.indexOf('--file') + 1], '/selected-driver.c');
  });
}
