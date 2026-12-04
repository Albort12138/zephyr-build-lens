// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const vscode = require('vscode');

async function run() {
  const source = process.env.DEVICE_PREVIEW_TEST_SOURCE;
  const snapshot = process.env.DEVICE_PREVIEW_TEST_SNAPSHOT;
  const python = process.env.DEVICE_PREVIEW_TEST_PYTHON;
  assert.ok(source && snapshot && python, 'Set the three DEVICE_PREVIEW_TEST_* environment variables');
  const extension = vscode.extensions.getExtension('build-lens-local.zephyr-build-lens');
  assert.ok(extension, 'Development extension loaded');
  const api = await extension.activate();
  await vscode.commands.executeCommand('devicePreview.selectSnapshot', vscode.Uri.file(snapshot));
  await vscode.commands.executeCommand('devicePreview.selectPython', python);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(source));
  const lines = doc.getText().split(/\r?\n/);
  const evidence = [];
  for (const macro of ['PMU_POWERCON_PARENT_DEFINE', 'PMU_POWERCON_DEFINE', 'PMU_POWERCON_PWM']) {
    const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const start = lines.findIndex(line => line.startsWith('#define ' + macro + '('));
    assert.ok(start >= 0);
    let end = start;
    while (lines[end].trimEnd().endsWith('\\')) end++;
    editor.selection = new vscode.Selection(start, 0, end, lines[end].length);
    const result = await vscode.commands.executeCommand('devicePreview.openDetails');
    assert.ok(result, 'Preview command returned');
    assert.equal(result.error, undefined);
    assert.equal(result.macro, macro);
    const view = api.getLastPreview();
    const deadline = Date.now() + 10000;
    while ((!view.ready || view.panel.viewColumn === undefined) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(view.ready, true, 'Actual Webview script rendered');
    assert.equal(view.rendered.activeTab, 'macro', 'Defaults to selected macro output, not device');
    assert.ok(view.panel.visible);
    assert.equal(view.panel.viewColumn, vscode.ViewColumn.Two);
    assert.equal(view.model.macro_trace.tokens_match, true);
    const parentPath = '/soc/peripheral@40000000/pmu-powercon@40520000';
    assert.ok(view.renderedTree.some(node => node.path === parentPath && node.parent === '/soc/peripheral@40000000'));
    if (macro === 'PMU_POWERCON_PWM') {
      assert.equal(result.devices, 1);
      assert.equal(view.model.invocations.length, 8);
      assert.equal(view.model.generated_objects.length, 0);
      assert.equal(view.model.invocations.filter(call => call.context.kind === 'static_assert').length, 6);
      assert.ok(view.rendered.content.includes('dcdc.pwm_mask'));
      assert.ok(view.rendered.content.includes('0x00600000'));
      assert.ok(view.rendered.content.includes('dcdc.pwm_value'));
      assert.ok(view.rendered.content.includes('0x00400000'));
    } else {
      assert.equal(result.devices, macro === 'PMU_POWERCON_DEFINE' ? 6 : 7);
      assert.ok(view.renderedTree.some(node => node.path === parentPath + '/ldo0v8' && node.parent === parentPath));
      const rail = view.model.devices.find(device => device.id.endsWith('/ldo0v8'));
      assert.ok(rail.data.ref);
      assert.equal(view.model.objects[rail.config.ref].value.fields.common.fields.min_uv.value, 800000);
      if (macro === 'PMU_POWERCON_DEFINE') {
        assert.equal(view.model.invocations.length, 6);
        const displayedRoles = view.rendered.outputObjects.filter(item => item.node.endsWith('/ldo0v8')).map(item => item.role);
        assert.deepEqual(displayedRoles.sort(), ['config', 'data', 'device']);
        assert.ok(view.rendered.content.includes('pmu_powercon_regulator_config'));
        assert.ok(view.rendered.content.includes('pmu_powercon_regulator_data'));
      } else {
        const parent = view.model.devices.find(device => device.id === parentPath);
        assert.equal(parent.data.null, true);
      }
    }
    assert.ok(vscode.window.tabGroups.all.flatMap(group => group.tabs)
      .some(tab => tab.input instanceof vscode.TabInputWebview));
    evidence.push({ macro, result, nativeWebview: true, viewColumn: view.panel.viewColumn,
      rendered: view.rendered, precision: view.model.precision,
      trace: view.model.macro_trace, invocations: view.model.invocations.length });
    view.panel.dispose();
  }
  if (process.env.DEVICE_PREVIEW_TEST_RESULT) {
    await fs.writeFile(process.env.DEVICE_PREVIEW_TEST_RESULT, JSON.stringify(evidence, null, 2));
  }
  console.log('Zephyr Build Lens: parent, DEFINE and PWM native Extension Host checks passed');
}

module.exports = { run };
