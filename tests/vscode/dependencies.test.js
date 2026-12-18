// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { renderPanel } = require('../../extensions/vscode/src/render');
const { renderBuildHover } = require('../../extensions/vscode/src/hover-content');

function model() {
  const devices = [
    { id: '/spi', symbol: '__device_dts_ord_115', node: { path: '/spi' }, state: 'instantiated', objects: ['__device_dts_ord_115', 'deps'] },
    { id: '/clock', symbol: '__device_dts_ord_27', node: { path: '/clock' }, state: 'instantiated', objects: ['__device_dts_ord_27'] },
    { id: '/spi/flash', symbol: '__device_dts_ord_117', node: { path: '/spi/flash' }, state: 'instantiated', objects: ['__device_dts_ord_117'] },
  ];
  const obj = symbol => ({ symbol, value: { kind: 'struct', type: 'device', fields: {} } });
  return { kind: 'dts_node', selected_path: '/spi', focus_path: '/spi',
    snapshot_id: 'deps-build', build: { board: 'fixture', directory: '/build' },
    selection: { file: '/app.overlay' }, devices: [devices[0]], all_devices: devices,
    freshness: { status: 'unchanged_since_extraction' }, warnings: [], comparison: { status: 'unavailable' },
    objects: {
      __device_dts_ord_115: { ...obj('__device_dts_ord_115'), value: { kind: 'struct', type: 'device', fields: {
        deps: { kind: 'pointer', type: 'const device_handle_t *', ref: 'deps' } } } },
      __device_dts_ord_27: obj('__device_dts_ord_27'),
      __device_dts_ord_117: obj('__device_dts_ord_117'),
      deps: { symbol: 'deps', address: '0x1000', size: 10,
        value: { kind: 'array', count: 5, items: [2, -32768, -32768, 3, 32767].map(value => ({ kind: 'scalar', type: 'device_handle_t', value })) },
        dependencies: { status: 'resolved', dynamic: false, groups: [
          { kind: 'required', items: [{ index: 0, handle: 2, device: '__device_dts_ord_27', path: '/clock' }] },
          { kind: 'injected', items: [] },
          { kind: 'supported', items: [{ index: 3, handle: 3, device: '__device_dts_ord_117', path: '/spi/flash' }] },
        ], generated_source: { status: 'matched', source: { path: '/build/zephyr/device_deps.c', line: 12 },
          declaration: 'deps[] = { 2, Z_DEVICE_DEPS_SEP, Z_DEVICE_DEPS_SEP, 3, Z_DEVICE_DEPS_ENDS };' } },
      },
    },
  };
}

function panel(data) {
  const elements = new Map(), handlers = new Map();
  const context = vm.createContext({ acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); },
      querySelectorAll: () => [], addEventListener(type, handler) { handlers.set(type, handler); } },
    window: { addEventListener() {} },
  });
  const output = renderPanel(data, 'deps-test');
  vm.runInContext(output.match(/<script nonce="deps-test">([\s\S]*?)<\/script>/)[1], context);
  return { elements, output, context, click(dataset) {
    handlers.get('click')({ target: { closest(selector) { return selector === 'button' ? { dataset } : undefined; } } });
  } };
}

test('dependency groups have distinct highlights, exact magic values and real device/DTS links', () => {
  const view = panel(model());
  const html = view.elements.get('main').innerHTML;
  for (const text of ['deps-required', 'deps-injected', 'deps-supported', 'Direct Dependencies',
    'Injected Dependencies', 'Supported', 'Empty group', '[0] 2', '0x0002',
    'Z_DEVICE_DEPS_SEP = -32768 (0x8000)', 'Z_DEVICE_DEPS_ENDS = 32767 (0x7fff)',
    'data-deps-node="/clock"', 'data-object="__device_dts_ord_27"', 'data-source="/build/zephyr/device_deps.c"']) {
    assert.ok(html.includes(text), text);
  }
  view.click({ depsNode: '/clock' });
  assert.ok(view.elements.get('main').innerHTML.startsWith('<h2>/clock</h2>'));
  assert.equal(vm.runInContext('tab', view.context), 'dts');
  view.click({ object: 'deps' });
  assert.ok(view.elements.get('object-detail').innerHTML.includes('deps-supported'));
  assert.ok(view.output.includes('--vscode-charts-blue') && view.output.includes('--vscode-charts-orange') && view.output.includes('--vscode-charts-green'));
});

test('unknown/null handles, dynamic image values and mismatched generated sources remain explicit', () => {
  const data = model(), deps = data.objects.deps.dependencies;
  deps.dynamic = true;
  deps.groups[1].items = [{ index: 2, handle: 99 }, { index: 3, handle: 0 }];
  deps.generated_source = { status: 'mismatch', declaration: '<script>bad()</script>' };
  const html = panel(data).elements.get('main').innerHTML;
  for (const value of ['Unresolved handle', 'DEVICE_HANDLE_NULL', 'Reserved slot',
    'Dynamic dependencies · image initializer only', 'Generated array differs from linked ELF']) assert.ok(html.includes(value), value);
  assert.ok(!html.includes('<script>bad()'));
  assert.ok(!html.includes('data-node="99"'));
});

test('hover group links retain the source request and identify the destination device', () => {
  const data = model();
  const markdown = renderBuildHover(data, 'safe-token');
  assert.ok(markdown.includes('🟦 Direct Dependencies'));
  const args = [...markdown.matchAll(/command:devicePreview.openDetails\?([^\s)]+)/g)]
    .map(match => JSON.parse(decodeURIComponent(match[1])));
  assert.ok(args.some(([token, focus]) => token === 'safe-token' && focus?.path === '/clock' && focus.object === '__device_dts_ord_27'));
  data.freshness.status = 'pending';
  assert.ok(!renderBuildHover(data, 'safe-token').includes('🟦 Direct Dependencies'));
});

test('localized dependency views escape source data and support a focused object from Hover', () => {
  const data = model();
  data.uiLanguage = 'zh-cn';
  data.focus_object = 'deps';
  data.objects.deps.dependencies.generated_source.declaration = 'deps[] = { "</pre><script>bad()</script>" };';
  const view = panel(data);
  assert.ok(view.elements.get('object-detail').innerHTML.includes('直接依赖'));
  assert.ok(!view.elements.get('object-detail').innerHTML.includes('<script>bad()'));
  assert.ok(view.elements.get('object-detail').innerHTML.includes('&lt;script&gt;'));
});
