// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeLanguage, getTranslator, evidenceText } = require('../../extensions/vscode/src/l10n');
const { renderBuildHover } = require('../../extensions/vscode/src/hover-content');
const { renderPanel } = require('../../extensions/vscode/src/render');
const { inspectPython } = require('../../extensions/vscode/src/runtime');
const sample = { snapshot_id: 'snapshot', selection: { macro: { name: 'DEVICE_DEFINE' } },
  build: { board: 'board', directory: '/build' }, devices: [], objects: {},
  warnings: [], freshness: { status: 'stale' }, comparison: { status: 'unavailable' }, expansions: [] };

test('English is the default and fallback; supported VS Code language tags select Chinese', () => {
  for (const locale of [undefined, '', 'en', 'en-US', 'fr', 'zh-tw']) assert.equal(normalizeLanguage(locale), 'en');
  for (const locale of ['zh-cn', 'zh_CN', 'zh-Hans']) assert.equal(normalizeLanguage(locale), 'zh-cn');
  assert.equal(getTranslator('zh-cn')('Expansion {0}', 2), '展开 2');
  assert.equal(getTranslator('fr')('No baseline'), 'No baseline');
});

test('hover and details use the same language without translating source symbols or raw evidence', () => {
  const english = renderBuildHover(sample, 'token');
  const chinese = renderBuildHover(sample, 'token', 'zh-cn');
  assert.ok(english.includes('Keep open') && english.includes('No baseline'));
  assert.ok(!/[\p{Script=Han}]/u.test(english));
  assert.ok(chinese.includes('保留查看') && chinese.includes('无可用基线'));
  assert.ok(chinese.includes('DEVICE\\_DEFINE'));
  assert.ok(renderPanel(sample, 'nonce').includes('lang="en"'));
  const translated = renderPanel({ ...sample, uiLanguage: 'zh-cn' }, 'nonce');
  assert.ok(translated.includes('lang="zh-cn"'));
  assert.ok(translated.includes('构建与证据') || translated.includes('原始构建证据'));
  assert.equal(sample.selection.macro.name, 'DEVICE_DEFINE');
});

test('saved legacy notes are translated for display while unknown diagnostics remain raw', () => {
  const raw = '构建时源码一致性未验证：当前宏展开与旧 ELF 的关系属于候选关联。';
  assert.ok(evidenceText(raw, getTranslator('en')).includes('candidate'));
  assert.equal(evidenceText(raw, getTranslator('zh-cn')), raw);
  assert.equal(evidenceText('driver_specific_note', getTranslator('en')), 'driver_specific_note');
});

test('interpreter validation follows the UI locale before importing the core', async () => {
  const run = async () => ({ stdout: JSON.stringify({ version: [3, 9, 6], pyelftools: false }) });
  await assert.rejects(inspectPython('python', run, 'zh-cn'), /需要 Python 3.12/);
  await assert.rejects(inspectPython('python', run, 'en'), /Python 3.12 or newer/);
});

test('all manifest messages have English and Chinese entries; test package identity uses Build Lens branding', () => {
  const manifest = require('../../extensions/vscode/package.json');
  const english = require('../../extensions/vscode/package.nls.json');
  const chinese = require('../../extensions/vscode/package.nls.zh-cn.json');
  for (const [, key] of JSON.stringify(manifest).matchAll(/%([^%]+)%/g)) {
    assert.ok(english[key], key); assert.ok(chinese[key], key);
  }
  assert.equal(manifest.displayName, 'Zephyr Build Lens');
  assert.equal(manifest.name, 'zephyr-build-lens');
  assert.equal(manifest.publisher, 'build-lens-local');
  assert.equal(manifest.version, '26.0.0');
  assert.equal(manifest.preview, true);
  assert.equal(manifest.icon, 'assets/icon.png');
});
