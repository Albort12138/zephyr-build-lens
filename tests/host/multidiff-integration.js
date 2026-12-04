// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

// Run in an isolated VS Code profile with the packaged extension installed. The
// optional checkpoint lets a UI test focus the macro inside the native multi-diff.
async function run() {
  const root = process.env.DEVICE_PREVIEW_REVIEW_FIXTURE;
  const resultFile = process.env.DEVICE_PREVIEW_TEST_RESULT;
  const extension = vscode.extensions.getExtension('build-lens-local.zephyr-build-lens');
  const api = await extension.activate();
  const source = vscode.Uri.file(path.join(root, 'driver.c'));
  const before = vscode.Uri.file(path.join(root, 'before.c'));
  const other = vscode.Uri.file(path.join(root, 'other.c'));
  const otherBefore = vscode.Uri.file(path.join(root, 'other-before.c'));
  await fs.writeFile(other.fsPath, '#define OTHER(n) ((n) + 2)\n');
  await fs.writeFile(otherBefore.fsPath, '#define OTHER(n) ((n) + 1)\n');
  await vscode.commands.executeCommand('devicePreview.selectSnapshot', vscode.Uri.file(path.join(root, 'snapshot.json')));
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(other));
  await vscode.commands.executeCommand('vscode.changes', 'Build Lens · multi-file Changes', [
    [source, before, source], [other, otherBefore, other],
  ]);
  await new Promise(resolve => setTimeout(resolve, 800));
  const doc = await vscode.workspace.openTextDocument(source);
  const line = doc.getText().split('\n').findIndex(value => value.startsWith('#define PMU_POWERCON_PARENT_DEFINE'));
  const position = new vscode.Position(line, 12);
  const evidence = { hostVersion: vscode.version, platform: process.platform,
    nativeMultiDiff: true, source: source.fsPath, line: line + 1,
    activeSource: vscode.window.activeTextEditor?.document.uri.fsPath,
    visibleSources: vscode.window.visibleTextEditors.map(editor => editor.document.uri.fsPath) };
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', source, position);
  assert.ok(hovers.some(hover => hover.contents.some(content => content.value?.includes('Zephyr Build Lens'))));
  const view = api.getLastHover();
  assert.equal(view.document, doc);
  assert.ok(view.model.invocations.length > 0);
  assert.ok(view.contents[0].value.includes('0xffffffff'));
  evidence.passiveHover = { devices: view.model.devices.length, invocations: view.model.invocations.length };
  // This host exposes the modified-side TextEditor. Use only its public API to
  // place the caret; tests in hover.test.js cover hosts that expose no editor.
  const nativeEditor = vscode.window.visibleTextEditors.find(editor => editor.document === doc);
  if (nativeEditor) nativeEditor.selection = new vscode.Selection(position, position);
  const checkpoint = process.env.DEVICE_PREVIEW_UI_CHECKPOINT;
  if (checkpoint) {
    await fs.writeFile(checkpoint, 'ready');
    const deadline = Date.now() + 55000;
    while (Date.now() < deadline) {
      try { await fs.access(checkpoint + '.continue'); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
  }
  if (checkpoint) {
    const inspected = await vscode.commands.executeCommand('devicePreview.previewSelection', source);
    assert.equal(inspected?.presentation, 'hover');
    assert.equal(api.getLastHover().document, doc);
    const deadline = Date.now() + 5000;
    while (api.getLastHover()?.loading && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(api.getLastHover().contents[0].value.includes('pmu_powercon_parent_init_0'));
    evidence.contextInspect = inspected;
  }
  await vscode.commands.executeCommand('devicePreview.openDetails', view.token);
  assert.equal(api.getLastPreview().model.selection.macro.name, 'PMU_POWERCON_PARENT_DEFINE');
  evidence.retainedDetails = true;
  await vscode.commands.executeCommand('devicePreview.closePreview');
  await fs.writeFile(resultFile, JSON.stringify(evidence, null, 2));
}

module.exports = { run };
