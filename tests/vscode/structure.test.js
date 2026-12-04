// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { objectTree, relatedDtsTree } = require('../../extensions/vscode/src/structure');

function model() {
  const pointer = ref => ({ type: 'const void *', kind: 'pointer', ref });
  const object = (type, fields) => ({ value: { type, kind: 'struct', fields } });
  const devices = [
    { id: '/soc/pmu', symbol: 'device_1', state: 'instantiated', node: { path: '/soc/pmu', labels: ['pmu'] } },
    { id: '/soc/pmu/rail', symbol: 'device_2', state: 'instantiated', node: { path: '/soc/pmu/rail', labels: ['rail'] } },
    { id: '/supply', symbol: 'supply_device', state: 'instantiated', node: { path: '/supply', labels: ['supply'] } },
  ];
  return { devices: [devices[1]], all_devices: devices, objects: {
    device_2: object('const device', { config: pointer('cfg'), data: pointer('data'), api: pointer('api') }),
    cfg: object('const rail_config', { common: { type: 'common_config', kind: 'struct', fields: {
      min_uv: { kind: 'scalar', type: 'int32_t', value: -1, value_hex: '0xffffffff', signed_value: '-1' },
    } }, parent: pointer('device_1'), supply: pointer('supply_device'), descriptor: pointer('desc'), loop: pointer('cfg') }),
    data: object('rail_data', { value: { kind: 'scalar', value_hex: '0xfedcba9876543210' } }),
    api: object('driver_api', { init: { kind: 'function', symbol: 'init_0', type: 'subroutine_type *' } }),
    desc: object('descriptor', { loop: pointer('cfg') }),
  } };
}

test('C object hierarchy preserves struct nesting, types, values and real reference targets', () => {
  const tree = objectTree(model(), 'device_2');
  assert.ok(tree.includes('config : const void * → cfg [const rail_config]'));
  assert.ok(tree.includes('│  ├─ common : common_config'));
  assert.ok(tree.includes('│  │  └─ min_uv : int32_t = 0xffffffff (signed -1)'));
  assert.ok(tree.includes('0xfedcba9876543210'));
  assert.ok(tree.includes('init : subroutine_type * → init_0'));
  assert.ok(tree.includes('loop : const void * → cfg [const rail_config] (shared reference)'));
});

test('C parent/supply arrows identify DTS nodes without embedding devices or changing containment', () => {
  const m = model();
  const tree = objectTree(m, 'device_2');
  assert.ok(tree.includes('parent : const void * → device_1 → /soc/pmu'));
  assert.ok(tree.includes('supply : const void * → supply_device → /supply'));
  const dts = relatedDtsTree(m);
  assert.ok(dts.includes('/soc/pmu (pmu)'));
  assert.ok(dts.includes('└─ rail (rail)'));
  assert.ok(!dts.includes('/supply'));
});

test('disabled DTS nodes survive without ELF objects and unions keep active-member uncertainty', () => {
  const m = model();
  m.devices.push({ id: '/soc/pmu/off', state: 'disabled_in_built_dts', node: { path: '/soc/pmu/off' } });
  assert.ok(relatedDtsTree(m).includes('off · disabled'));
  m.objects.cfg.value.fields.policy = { kind: 'union', type: 'policy', fields: { a: { value_hex: '0x01' }, b: { value_hex: '0x02' } } };
  const tree = objectTree(m, 'device_2');
  assert.ok(tree.includes('union · active member unknown'));
  assert.ok(tree.includes('a = 0x01'));
  assert.ok(tree.includes('b = 0x02'));
});

test('large referenced objects do not swallow later config/data/API root fields', () => {
  const m = model();
  m.objects.cfg.value.fields = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['field_' + i, { value_hex: '0x01' }]));
  const tree = objectTree(m, 'device_2');
  assert.ok(tree.includes('More in details'));
  assert.ok(tree.includes('data : const void * → data [rail_data]'));
  assert.ok(tree.includes('api : const void * → api [driver_api]'));
});
