// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerBuildIntegration, readIndex } = require('../../extensions/vscode/src/build-integration');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lens-integration-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, '.west', 'build-lens');
  await fs.mkdir(directory, { recursive: true });
  const source = path.join(root, 'zephyr');
  const entry = { source_workspace: source, build_directory: path.join(root, 'build-a'),
    snapshot: path.join(root, 'snapshot-a.json'), board: 'board-a', scope: 'uncommitted' };
  const write = builds => fs.writeFile(path.join(directory, 'index.json'), JSON.stringify({ schema: 'zephyr-build-lens-index/1', builds }));
  await write({ a: entry });
  return { root, source, entry, write };
}

function harness(fixture, language) {
  const state = new Map([['buildIntegrations', [{ source: fixture.source, workspace: fixture.root }]]]);
  const context = { subscriptions: [], workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } };
  const commands = new Map();
  const picks = [], notices = [];
  const vscode = { env: { language }, workspace: { getWorkspaceFolder: () => ({ uri: { fsPath: fixture.source } }) },
    commands: { registerCommand(name, callback) { commands.set(name, callback); return { dispose() {} }; } },
    window: { activeTextEditor: { document: { uri: { fsPath: fixture.source } } },
      showQuickPick: async (values, options) => { picks.push({ values, options }); return values[1]; },
      showInformationMessage: message => notices.push(message) } };
  const discover = registerBuildIntegration({ vscode, context });
  return { discover, state, commands, picks, notices };
}

test('the native build picker exposes the full path and explains an empty index in Chinese', async t => {
  const f = await fixture(t);
  const h = harness(f, 'zh-cn');
  const choose = h.commands.get('devicePreview.useIntegratedBuild');
  await choose();
  const { values, options } = h.picks[0];
  assert.equal(values[0].label, f.entry.board);
  assert.equal(values[0].description, '未提交的修改');
  assert.equal(values[0].detail, f.entry.build_directory);
  assert.equal(options.matchOnDetail, true);
  assert.match(options.placeHolder, /构建路径/);
  await f.write({});
  await choose();
  assert.equal(h.picks.length, 1);
  assert.match(h.notices[0], /还没有集成的构建/);
});

test('workspace index is filtered by source and reread after an Agent build', async t => {
  const f = await fixture(t);
  const h = harness(f);
  const document = { uri: { fsPath: path.join(f.source, 'driver.c') } };
  assert.equal(await h.discover(document, false), f.entry.snapshot);
  const next = { ...f.entry, snapshot: path.join(f.root, 'snapshot-next.json') };
  await f.write({ a: next, wrong: { ...f.entry, source_workspace: path.join(f.root, 'another-worktree') } });
  assert.equal(await h.discover(document, false), next.snapshot);
  assert.equal((await readIndex(f.root, f.source)).length, 1);
});

test('multiple boards require a choice and retain the chosen build identity', async t => {
  const f = await fixture(t);
  const other = { ...f.entry, board: 'board-b', build_directory: path.join(f.root, 'build-b'), snapshot: path.join(f.root, 'b.json') };
  await f.write({ a: f.entry, b: other });
  const h = harness(f);
  const document = { uri: { fsPath: path.join(f.source, 'driver.c') } };
  await assert.rejects(h.discover(document, false), /Multiple builds/);
  assert.equal(await h.discover(document, true), other.snapshot);
  assert.equal(h.state.get('integratedBuild'), other.build_directory);
  assert.equal(await h.discover(document, false), other.snapshot);
});

function registrationHarness(f, { chooseCandidate = 0 } = {}) {
  const commands = new Map(), messages = [], choices = [], calls = [];
  const state = new Map();
  const vscode = {
    env: { language: 'en' }, Uri: { file: fsPath => ({ fsPath }) },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_, fallback) => fallback }) },
    commands: { registerCommand(name, handler) { commands.set(name, handler); return { dispose() {} }; } },
    ProgressLocation: { Notification: 1 },
    window: {
      showQuickPick: async (items, options) => { choices.push({ items, options }); return items[chooseCandidate]; },
      showErrorMessage: message => messages.push(message), showInformationMessage: message => messages.push(message),
      withProgress: (_, run) => run(),
    },
  };
  registerBuildIntegration({ vscode,
    context: { subscriptions: [], workspaceState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } },
    exec: async (command, args) => {
      calls.push({ command, args });
      if (args[0] === '-c') return { stdout: JSON.stringify({ version: [3, 12, 9], executable: command, pyelftools: true }) };
      return { stdout: JSON.stringify({ enabled: true, workspace: f.root }) };
    },
    corePath: () => path.join(__dirname, '../core/cli.py'), output: { appendLine() {} },
  });
  return { commands, messages, choices, calls, state };
}

async function configuredBuild(f, name, source = f.source) {
  const build = path.join(f.root, name);
  await fs.mkdir(build, { recursive: true });
  await fs.writeFile(path.join(build, 'CMakeCache.txt'), `# Cache file\r\n\r\n//Zephyr base\r\nZEPHYR_BASE:PATH=${source}\r\n\r\n//Board\r\nBOARD:STRING=board-${name}\r\n`);
  return build;
}

test('enable explains a missing CMake cache before probing Python or writing state', async t => {
  const f = await fixture(t), h = registrationHarness(f);
  const selected = path.join(f.root, 'report-without-cache'); await fs.mkdir(selected);
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: selected });
  assert.match(result.error, /not a configured Zephyr build directory/);
  assert.match(result.error, /Enable for future builds/);
  assert.doesNotMatch(result.error, /ENOENT/);
  assert.equal(h.calls.length, 0); assert.equal(h.state.size, 0);
});

test('enable offers explicit build choices from snapshots and passes the chosen real cache directory', async t => {
  const f = await fixture(t), selected = path.join(f.root, 'reports');
  for (const name of ['active', 'profile']) {
    const build = await configuredBuild(f, name);
    const folder = path.join(selected, name + '-snapshot'); await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'snapshot.json'), JSON.stringify({ schema: 'zephyr-device-preview/1', source: { workspace: f.source }, build: { directory: build } }));
  }
  const h = registrationHarness(f, { chooseCandidate: 1 });
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: selected });
  assert.equal(result.error, undefined);
  assert.equal(h.choices.length, 1); assert.equal(h.choices[0].items.length, 2);
  const chosen = await fs.realpath(path.join(f.root, 'profile'));
  const argv = h.calls.find(call => call.args.includes('enable')).args;
  assert.equal(argv[argv.indexOf('--build-dir') + 1], chosen);
  assert.equal(h.state.get('integratedBuild'), chosen);
});

test('cancelling snapshot-to-build choice performs no registration', async t => {
  const f = await fixture(t), build = await configuredBuild(f, 'actual');
  const report = path.join(f.root, 'snapshot'); await fs.mkdir(report);
  await fs.writeFile(path.join(report, 'snapshot.json'), JSON.stringify({ schema: 'zephyr-device-preview/1', source: { workspace: f.source }, build: { directory: build } }));
  const h = registrationHarness(f, { chooseCandidate: 99 });
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: report });
  assert.equal(result, undefined); assert.equal(h.choices.length, 1);
  assert.equal(h.calls.length, 0); assert.equal(h.state.size, 0);
});

test('an existing cache from another source workspace is rejected before Python runs', async t => {
  const f = await fixture(t), build = await configuredBuild(f, 'wrong', path.join(f.root, 'other-source'));
  const h = registrationHarness(f);
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: build });
  assert.match(result.error, /another source workspace/); assert.equal(h.calls.length, 0);
});


test('stale, malformed and wrong-source snapshot references never authorize a build', async t => {
  const f = await fixture(t), report = path.join(f.root, 'report');
  const wrong = await configuredBuild(f, 'other', path.join(f.root, 'other-source'));
  const values = [null, { schema: 'unknown' },
    { schema: 'zephyr-device-preview/1', source: { workspace: f.source }, build: { directory: path.join(f.root, 'deleted-build') } },
    { schema: 'zephyr-device-preview/1', source: { workspace: f.source }, build: { directory: wrong } },
  ];
  for (const [index, value] of values.entries()) {
    const directory = path.join(report, String(index)); await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'snapshot.json'), JSON.stringify(value));
  }
  const h = registrationHarness(f);
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: report });
  assert.match(result.error, /not a configured Zephyr build directory/);
  assert.equal(h.choices.length, 0); assert.equal(h.calls.length, 0); assert.equal(h.state.size, 0);
});

test('a sysbuild parent cache without ZEPHYR_BASE explains the required image directory', async t => {
  const f = await fixture(t), build = path.join(f.root, 'sysbuild'); await fs.mkdir(build);
  await fs.writeFile(path.join(build, 'CMakeCache.txt'), 'BOARD:STRING=some-board\n');
  const h = registrationHarness(f);
  const result = await h.commands.get('devicePreview.enableBuildIntegration')({ source: f.source, workspace: f.root, buildDirectory: build });
  assert.match(result.error, /image\/domain directory/); assert.equal(h.calls.length, 0);
});
