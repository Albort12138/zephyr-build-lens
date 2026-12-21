// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderPanel } = require('../../extensions/vscode/src/render');

const model = {
  selection: { file: '/source/driver.c', macro: { name: 'MAKE_DEVICE', start: 1, end: 8 } },
  build: { board: 'fixture', directory: '/build' }, snapshot_id: 'fixture', devices: [],
  warnings: ['<script>attack()</script>'], freshness: { status: 'stale' },
  expansions: [{ source: { line: 12 }, declarations: ['cfg_0'], text: '</script><script>attack()</script>' }],
};

test('renders an editor-native selection inspector without a server or iframe', () => {
  const output = renderPanel(model, 'test-nonce');
  assert.ok(output.includes('MAKE_DEVICE'));
  assert.ok(output.includes('acquireVsCodeApi()'));
  assert.ok(output.indexOf('id="evidence-status"') < output.indexOf('<details class="build-evidence">'));
  assert.ok(!output.includes('<iframe'));
  assert.ok(!output.includes('http://'));
  assert.ok(output.includes("default-src 'none'"));
  assert.ok(output.includes('Build evidence'));
});

test('source and compiler output cannot inject script elements', () => {
  const output = renderPanel(model, 'test-nonce');
  assert.ok(!output.includes('<script>attack()'));
  assert.ok(output.includes('&lt;script&gt;'));
  assert.ok(output.includes('\\u003c/script'));
});

test('manifest contributes the editor right-click action', () => {
  const manifest = require('../../extensions/vscode/package.json');
  assert.equal(manifest.contributes.menus['editor/context'][0].command, 'devicePreview.previewSelection');
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
});

test('webview field cells and full structures retain exact hexadecimal integers', () => {
  const vm = require('node:vm');
  const elements = new Map();
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {});
        return elements.get(id);
      },
      querySelectorAll: () => [], addEventListener() {},
    },
    window: { addEventListener() {} },
  });
  const output = renderPanel({ ...model, objects: {} }, 'test-nonce');
  const script = output.match(/<script nonce="test-nonce">([\s\S]*?)<\/script>/)[1];
  vm.runInContext(script, context);
  context.sample = { kind: 'scalar', type: 'uint64_t', size: 8,
    value: Number('18364758544493064720'), value_hex: '0xfedcba9876543210' };
  assert.ok(vm.runInContext('rows(sample)', context).includes('<td>0xfedcba9876543210</td>'));
  assert.ok(vm.runInContext('pretty(sample)', context).includes('0xfedcba9876543210'));
  context.sample = { kind: 'scalar', type: 'int32_t', size: 4, value: -1, value_hex: '0xffffffff', signed_value: '-1' };
  assert.ok(vm.runInContext('rows(sample)', context).includes('<td>0xffffffff<small class="signed">signed -1</small></td>'));
  context.sample = { kind: 'scalar', type: 'float', size: 4, value: 1.0 };
  assert.ok(vm.runInContext('rows(sample)', context).includes('<td>1</td>'));
});

test('DTS selection opens merged subtree, C objects and references in one overview', () => {
  const vm = require('node:vm');
  const root = { id: '/soc/rail', symbol: '__device_1', state: 'instantiated',
    objects: ['__device_1', 'cfg', 'data', 'descriptor'],
    node: { path: '/soc/rail', labels: ['rail'], sources: [],
      properties: { voltage: 'voltage = < 0xc3500 >;', supply: 'supply = < &input >;', 'active-low': 'active-low;' },
      property_details: { voltage: { source: { path: '/board.overlay', line: 15 } },
        supply: { references: [{ token: '&input', path: '/input' }] } } } };
  const disabled = { id: '/soc/rail/off', symbol: null, state: 'disabled_in_built_dts',
    objects: [], node: { path: '/soc/rail/off', sources: [], status: 'disabled',
      properties: { status: 'status = "disabled";' } } };
  const input = { id: '/input', symbol: null, state: 'not_instantiated_in_elf', objects: [],
    node: { path: '/input', labels: ['input'], properties: {}, sources: [] } };
  const cstruct = (name, value) => ({ symbol: name, value: { kind: 'struct', type: name,
    fields: { voltage: { kind: 'scalar', type: 'uint32_t', size: 4, value, value_hex: '0x' + value.toString(16).padStart(8, '0') } } } });
  const dts = { ...model, kind: 'dts_node', selected_path: root.id,
    selection: { file: '/board.overlay', start: 12, end: 15, node: { path: root.id } },
    all_devices: [root, disabled, input], devices: [root, disabled],
    objects: { __device_1: { symbol: '__device_1', value: { fields: {
      config: { ref: 'cfg' }, data: { ref: 'data' }, api: { null: true } } } },
      cfg: cstruct('cfg', 800000), data: cstruct('data', 0), descriptor: cstruct('descriptor', 0) },
    comparison: { status: 'unavailable' }, expansions: [] };
  const elements = new Map();
  const messages = [];
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage(value) { messages.push(value); } }),
    document: {
      getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); },
      querySelectorAll: () => [], addEventListener() {},
    }, window: { addEventListener() {} },
  });
  const output = renderPanel(dts, 'test-nonce');
  vm.runInContext(output.match(/<script nonce="test-nonce">([\s\S]*?)<\/script>/)[1], context);
  assert.equal(messages[0].activeTab, 'node');
  const content = elements.get('main').innerHTML;
  assert.ok(content.indexOf('Final properties') < content.indexOf('Merged DTS subtree'));
  assert.match(content, /class="property-value">&lt; 0xc3500 &gt;<\/code>/);
  assert.match(content, /class="property-value">Present<\/code>/);
  assert.match(content, /voltage = &lt; 0xc3500 &gt;;/);
  for (const value of ['0xc3500', '0x000c3500', '/board.overlay:15', 'disabled', 'descriptor',
    'data-node="/input"', 'C objects for this node', 'Other references']) assert.ok(content.includes(value), value);
  assert.ok(!vm.runInContext("subtreeText('/soc/rail')", context).includes('input {'));
  assert.ok(elements.get('tree').innerHTML.includes('data-role="config"'));
  assert.ok(!elements.get('tree').innerHTML.includes('data-node="/input"'));
});

test('snapshot identity remains accessible in collapsed build details', () => {
  const output = renderPanel({ ...model, snapshot_path: '/reviews/run-3/snapshot.json',
    identity: { application: '/samples/hello_world', snapshot_created_at: '2026-11-17T08:00:00Z' } }, 'nonce');
  assert.ok(output.includes('<span>/samples/hello_world</span>'));
  assert.ok(output.includes('<span>/reviews/run-3/snapshot.json</span>'));
  assert.ok(output.includes('<span>2026-11-17T08:00:00Z</span>'));
  assert.ok(output.includes('Build finished') && output.includes('Not recorded'));
});


test('Quick Look keeps board visible and snapshot identity accessible in Build evidence', () => {
  const output = renderPanel({ ...model, presentation: 'quickLook',
    snapshot_path: '/build/review/snapshot.json' }, 'nonce');
  assert.ok(output.includes('Close (Escape)'));
  assert.match(output, /class="board"[^>]*>fixture<\/code>/);
  assert.ok(output.includes('<span>/build/review/snapshot.json</span>'));
  assert.ok(output.includes('data-close-preview'));
  assert.ok(output.includes("default-src 'none'"));
});

test('Details keeps editor edits visible through disk-only checks and clears them after verification', () => {
  const vm = require('node:vm');
  const elements = new Map();
  let receive;
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: {
      getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); },
      querySelectorAll: () => [], addEventListener() {},
    }, window: { addEventListener(_, callback) { receive = callback; } },
  });
  const output = renderPanel({ ...model, objects: {}, freshness: { status: 'unchanged_since_extraction' } }, 'nonce');
  vm.runInContext(output.match(/<script nonce="nonce">([\s\S]*?)<\/script>/)[1], context);
  receive({ data: { type: 'dirty-source' } });
  receive({ data: { type: 'freshness', status: { status: 'unchanged_since_extraction' } } });
  assert.match(elements.get('freshness').textContent, /Source edited/);
  assert.match(elements.get('evidence-status').textContent, /Source edited.*correspondence unverified/);
  receive({ data: { type: 'freshness', editor_inputs_changed: false,
    status: { status: 'unchanged_since_extraction', build_graph_state: 'started_or_unfinished' } } });
  assert.match(elements.get('freshness').textContent, /running or failed/);
  assert.doesNotMatch(elements.get('freshness').textContent, /Source edited/);
  receive({ data: { type: 'freshness', editor_inputs_changed: false,
    status: { status: 'unchanged_since_extraction', build_graph_state: 'elf_target_completed' } } });
  assert.match(elements.get('freshness').textContent, /Recorded inputs unchanged/);
  assert.doesNotMatch(elements.get('freshness').textContent, /running or failed|Source edited/);
  receive({ data: { type: 'freshness', status: { status: 'unchanged_since_extraction',
    latest_build_attempt: 'failed; displayed artifact does not represent current changes' } } });
  assert.match(elements.get('freshness').textContent, /failed/);
  assert.match(elements.get('evidence-status').textContent, /previous build/);
  receive({ data: { type: 'status-error', text: 'Cannot verify snapshot.' } });
  receive({ data: { type: 'dirty-source', dirty: true } });
  assert.match(elements.get('evidence-status').textContent, /Source edited.*Cannot verify/);
  receive({ data: { type: 'freshness', editor_inputs_changed: false, status: { status: 'stale' } } });
  assert.match(elements.get('evidence-status').textContent, /Stale snapshot.*correspondence unverified/);
  assert.doesNotMatch(elements.get('evidence-status').textContent, /Cannot verify|Source edited/);
});
