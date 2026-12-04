// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getTranslator } = require('../../extensions/vscode/src/l10n');

// Execute the real routing modules with Windows path semantics. The filesystem
// accepts drive-letter aliases but deliberately preserves their realpath spelling.
// This does not pretend to launch a Windows extension host on the test machine.
function fixture(paths = path.win32) {
  const files = new Map(), modules = new Map(), directories = new Map();
  const key = name => paths.resolve(name).replace(/^[a-z]:/i, drive => drive.toUpperCase());
  const missing = () => Object.assign(new Error('Not found'), { code: 'ENOENT' });
  const disk = {
    async readFile(name) { if (!files.has(key(name))) throw missing(); return files.get(key(name)); },
    async realpath(name) { return paths.resolve(name); },
    async stat(name) { const text = await this.readFile(name); return { isFile: () => true, size: text.length }; },
    async readdir(name) { return directories.get(key(name)) || []; },
  };
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    const module = { exports: {} }; modules.set(name, module);
    const filename = path.join(__dirname, '../../extensions/vscode/src', name + '.js');
    const context = vm.createContext({ module, __dirname: path.dirname(filename), process,
      require(id) {
        if (id === 'node:path') return paths;
        if (id === 'node:fs/promises') return disk;
        if (id === './l10n') return { getTranslator };
        if (id === './runtime') return { resolveRuntime: async () => ({ command: 'python.exe' }) };
        if (id.startsWith('./')) return load(id.slice(2));
        return require(id);
      },
    });
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return module.exports;
  }
  const source = 'C:\\repo\\zephyr', workspace = 'C:\\repo';
  const entry = { source_workspace: source, build_directory: 'C:\\repo\\build-a',
    snapshot: 'C:\\repo\\build-a\\snapshot.json', board: 'board-a', scope: 'uncommitted' };
  function index(entries) {
    files.set(key(paths.join(workspace, '.west', 'build-lens', 'index.json')),
      JSON.stringify({ schema: 'zephyr-build-lens-index/1', builds: entries }));
  }
  index({ a: entry });
  function harness(folder = 'c:/repo/zephyr') {
    const state = new Map([['buildIntegrations', [{ source, workspace }]]]);
    const commands = new Map(), choices = [];
    const vscode = { env: { language: 'en' }, Uri: { file: fsPath => ({ fsPath }) },
      workspace: { isTrusted: true, getWorkspaceFolder: () => ({ uri: { fsPath: folder } }),
        getConfiguration: () => ({ get: (_, fallback) => fallback }) },
      commands: { registerCommand(name, callback) { commands.set(name, callback); return { dispose() {} }; } },
      ProgressLocation: { Notification: 1 },
      window: { activeTextEditor: { document: { uri: { fsPath: folder + '/driver.c' } } },
        showQuickPick: async values => { choices.push(values); return values[0]; },
        withProgress: (_, run) => run(), showInformationMessage() {}, showErrorMessage() {},
        showOpenDialog: async () => { throw new Error('Must reuse the registered west workspace'); } },
    };
    const discover = load('build-integration').registerBuildIntegration({ vscode,
      context: { subscriptions: [], workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } },
      exec: async () => ({ stdout: '{}' }), corePath: () => 'C:\\extension\\core\\cli.py', output: { appendLine() {} },
    });
    return { state, commands, discover, choices, document: { uri: { fsPath: folder + '/driver.c' } } };
  }
  return { files, directories, key, load, source, workspace, entry, index, harness };
}

test('Windows index discovery accepts drive-letter aliases but rejects another worktree or drive', async () => {
  const f = fixture();
  f.index({ a: f.entry, other: { ...f.entry, source_workspace: 'C:/repo/other' },
    drive: { ...f.entry, source_workspace: 'D:/repo/zephyr' } });
  const found = await f.load('build-integration').readIndex(f.workspace, 'c:/repo/zephyr');
  assert.equal(found.length, 1);
  assert.equal(found[0].snapshot, f.entry.snapshot);
});

test('Windows automatic discovery routes a lowercase editor drive to the registered build', async () => {
  const f = fixture(), h = f.harness();
  assert.equal(await h.discover(h.document, false), f.entry.snapshot);
  assert.equal(h.choices.length, 0);
});

test('Windows selected build remains selected when its saved drive spelling differs', async () => {
  const f = fixture(), h = f.harness(f.source);
  const other = { ...f.entry, board: 'board-b', build_directory: 'C:/repo/build-b', snapshot: 'C:/repo/b.json' };
  f.index({ a: f.entry, b: other });
  h.state.set('integratedBuild', 'c:/repo/build-a');
  assert.equal(await h.discover(h.document, false), f.entry.snapshot);
  assert.equal(h.choices.length, 0);
});

test('Windows explicit build picker finds registrations with another drive spelling', async () => {
  const f = fixture(), h = f.harness();
  assert.equal(await h.commands.get('devicePreview.useIntegratedBuild')(), f.entry.snapshot);
  assert.equal(h.choices[0].length, 1);
});

test('Windows enable reuses and replaces a registration rather than prompting or duplicating it', async () => {
  const f = fixture(), h = f.harness();
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: 'c:/repo/zephyr', buildDirectory: null });
  assert.equal(result.error, undefined);
  assert.equal(h.state.get('buildIntegrations').length, 1);
  const disabled = await h.commands.get('devicePreview.disableBuildIntegration')({ source: f.source });
  assert.equal(disabled.error, undefined);
  assert.equal(h.state.get('buildIntegrations').length, 0);
});

test('Windows cache and snapshot candidates accept drive aliases and deduplicate the actual build', async () => {
  const f = fixture(), report = 'C:/repo/reports';
  f.files.set(f.key('C:/repo/build-a/CMakeCache.txt'), 'ZEPHYR_BASE:PATH=c:/repo/zephyr\nBOARD:STRING=board-a\n');
  f.files.set(f.key(report + '/snapshot.json'), JSON.stringify({ schema: 'zephyr-device-preview/1', source: { workspace: f.source }, build: { directory: f.entry.build_directory } }));
  f.files.set(f.key(report + '/another/snapshot.json'), JSON.stringify({ schema: 'zephyr-device-preview/1', source: { workspace: 'c:/repo/zephyr' }, build: { directory: 'c:/repo/build-a' } }));
  f.directories.set(f.key(report), [{ name: 'another', isDirectory: () => true }]);
  // Both aliases must be collected as evidence for one actual build.
  const module = f.load('build-directory');
  const direct = await module.inspectBuildDirectory('c:/repo/build-a', f.source);
  assert.equal(direct.build.configuration.BOARD, 'board-a');
  const found = await module.inspectBuildDirectory(report, 'c:/repo/zephyr');
  assert.equal(found.candidates.length, 1);
  assert.equal(found.candidates[0].snapshots.length, 2);
});

test('Windows duplicate snapshot spellings do not create ambiguous build choices', async () => {
  const f = fixture(), h = f.harness(f.source);
  f.index({ a: f.entry, alias: { ...f.entry, snapshot: 'c:/repo/build-a/snapshot.json' } });
  assert.equal(await h.discover(h.document, false), f.entry.snapshot);
});

test('POSIX source discovery keeps case-sensitive worktrees distinct', async () => {
  const f = fixture(path.posix);
  f.files.set(f.key('/repo/.west/build-lens/index.json'), JSON.stringify({ schema: 'zephyr-build-lens-index/1', builds: {
    upper: { ...f.entry, source_workspace: '/repo/Zephyr' }, lower: { ...f.entry, source_workspace: '/repo/zephyr' },
  } }));
  const found = await f.load('build-integration').readIndex('/repo', '/repo/zephyr');
  assert.equal(found.length, 1);
  assert.equal(found[0].source_workspace, '/repo/zephyr');
});

test('Windows drive normalization does not fold directory-name case', async () => {
  const f = fixture();
  f.index({ a: { ...f.entry, source_workspace: 'C:/repo/Zephyr' } });
  assert.equal((await f.load('build-integration').readIndex(f.workspace, 'c:/repo/zephyr')).length, 0);
});
