// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTopology } = require('../../extensions/vscode/src/topology');

function device(path, state = 'instantiated') {
  return { id: path, state, node: { path } };
}

test('DTS containment preserves ancestors, disabled children and unrelated branches', () => {
  const devices = [device('/soc/power'), device('/soc/power/ldo'),
    device('/soc/power/disabled', 'disabled_in_built_dts'), device('/soc/uart')];
  const tree = buildTopology(devices, ['/soc/power']);
  assert.equal(tree.root.path, '/');
  assert.equal(tree.nodes.get('/soc/power/ldo').parent, '/soc/power');
  assert.deepEqual([...tree.visible].sort(), ['/', '/soc', '/soc/power', '/soc/power/disabled', '/soc/power/ldo']);
  assert.equal(tree.nodes.get('/soc/power/disabled').device.state, 'disabled_in_built_dts');
  assert.equal(tree.nodes.get('/soc/power/disabled').related, false);
  assert.ok(tree.nodes.has('/soc/uart'));
});

test('child selection keeps the controller as context without claiming it matched', () => {
  const tree = buildTopology([device('/soc/power'), device('/soc/power/ldo'), device('/soc/power/dcdc')],
    ['/soc/power/ldo']);
  assert.equal(tree.nodes.get('/soc/power').related, false);
  assert.equal(tree.nodes.get('/soc/power/ldo').related, true);
  assert.ok(!tree.visible.has('/soc/power/dcdc'));
});

test('supply references never turn into DTS children; unmapped devices stay separate', () => {
  const rail = { ...device('/power/ldo'), config: { ref: 'external_supply' } };
  const tree = buildTopology([rail, device('/board/supply'), { id: 'legacy', node: null }], ['/power/ldo']);
  assert.equal(tree.nodes.get('/power/ldo').parent, '/power');
  assert.ok(!tree.visible.has('/board/supply'));
  assert.equal(tree.unmapped[0].id, 'legacy');
});
