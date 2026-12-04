// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function waitFor(check, description) {
  const deadline = Date.now() + 15000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(check(), description);
}

async function run() {
  const root = process.env.DEVICE_PREVIEW_REVIEW_FIXTURE;
  assert.ok(root, 'Set DEVICE_PREVIEW_REVIEW_FIXTURE to the isolated compiled fixture');
  const extension = vscode.extensions.getExtension('build-lens-local.zephyr-build-lens');
  const api = await extension.activate();
  await vscode.commands.executeCommand('devicePreview.selectSnapshot', vscode.Uri.file(path.join(root, 'snapshot.json')));
  const source = vscode.Uri.file(path.join(root, 'driver.c'));
  const doc = await vscode.workspace.openTextDocument(source);
  await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(path.join(root, 'before.c')), source, 'Zephyr Build Lens review fixture');
  await waitFor(() => vscode.window.activeTextEditor?.document.uri.toString() === source.toString(), 'Modified side of native diff is active');
  const editor = vscode.window.activeTextEditor;
  const lines = doc.getText().split('\n');
  const start = lines.findIndex(line => line.startsWith('#define PMU_POWERCON_PARENT_DEFINE'));
  let end = start;
  while (lines[end].trimEnd().endsWith('\\')) end++;
  editor.selection = new vscode.Selection(start, 0, end, lines[end].length);
  // Wait for the editor to finish revealing the programmatically selected range.
  let previous = '';
  let stable = 0;
  for (let attempt = 0; attempt < 40 && stable < 5; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    const ranges = JSON.stringify(editor.visibleRanges);
    stable = ranges === previous ? stable + 1 : 0;
    previous = ranges;
  }
  assert.ok(stable >= 5, 'Diff layout settled before measuring preview effects');
  const diffGroup = vscode.window.tabGroups.activeTabGroup;
  const diffTab = diffGroup.activeTab;
  const originalGroupCount = vscode.window.tabGroups.all.length;
  const originalSelection = editor.selection;
  const originalVisibleRanges = [...editor.visibleRanges];
  const originalTabs = [...diffGroup.tabs];
  const result = await vscode.commands.executeCommand('devicePreview.openDetails');
  assert.equal(result.error, undefined);
  const view = api.getLastPreview();
  await waitFor(() => view.ready, 'Actual Webview rendered');
  assert.equal(view.presentation, process.env.DEVICE_PREVIEW_TEST_PRESENTATION || 'quickLook');
  if (view.presentation === 'quickLook') {
    assert.equal(vscode.window.tabGroups.all.length, originalGroupCount, 'Quick Look creates no editor group');
    assert.equal(view.panel.viewColumn, undefined, 'Native panel has no editor column');
  }
  assert.deepEqual([...diffGroup.tabs], originalTabs, 'Main Changes tabs unchanged after transfer');
  assert.equal(diffGroup.activeTab, diffTab, 'Original diff remains selected in its group');
  assert.notEqual(view.panel.viewColumn, diffGroup.viewColumn, 'Preview moved out of the diff group');
  assert.deepEqual(editor.selection, originalSelection, 'Opening preview preserves source selection');
  assert.deepEqual([...editor.visibleRanges], originalVisibleRanges, 'Source scroll position preserved');
  const sequence = view.model.invocations[0].declaration_sequence;
  assert.equal(sequence[0].symbol, 'pmu_powercon_parent_init_0');
  assert.equal(sequence[1].symbol, 'pmu_powercon_children_0');
  assert.ok(view.rendered.content.includes('0xffffffff'));
  assert.ok(view.rendered.content.includes('signed -1'));
  assert.ok(view.rendered.content.includes('ldo0v8'));
  assert.equal(view.model.runtime.version[1], 12);
  const configLine = lines.findIndex(line => line.includes('.min_uv = -1'));
  editor.selection = new vscode.Selection(configLine, 2, configLine, lines[configLine].length);
  await waitFor(() => view.highlighted?.start === configLine + 1, 'Native editor selection reached Webview');
  assert.ok(view.highlighted.count > 0, 'Actual DOM contains highlighted source association');
  if (view.presentation !== 'quickLook') await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
  await waitFor(() => vscode.window.activeTextEditor?.document.uri.toString() === source.toString(), 'Source remains accessible');
  const repeat = await vscode.commands.executeCommand('devicePreview.openDetails');
  assert.equal(repeat.error, undefined);
  const updated = api.getLastPreview();
  assert.equal(updated.panel, view.panel, 'Repeat preview reuses the floating window');
  assert.equal(updated.reused, true);
  await waitFor(() => updated.ready, 'Updated preview rendered');
  const evidence = { quickLook: view.presentation === 'quickLook', noNewEditorTabs: true, selectionAndScrollPreserved: true, mainDiffPreserved: true, reusedWindow: true, nativeDiff: true, nativeWebview: true, sequence: sequence.map(entry => entry.symbol),
    sourceHighlight: view.highlighted, runtime: view.model.runtime, snapshot: view.snapshotPath,
    buildIdentity: view.model.identity, rendered: view.rendered };
  const edit = new vscode.WorkspaceEdit();
  edit.insert(source, new vscode.Position(lines.length - 1, 0), '\n/* isolated source drift */\n');
  await vscode.workspace.applyEdit(edit);
  editor.selection = new vscode.Selection(configLine + 1, 0, configLine + 1, 2);
  await waitFor(() => updated.highlighted?.valid === false, 'Changed source invalidates selection provenance');
  assert.equal(updated.highlighted.count, 0);
  evidence.changedSourceHighlight = updated.highlighted;
  await doc.save();
  if (process.env.DEVICE_PREVIEW_TEST_RESULT) await fs.writeFile(process.env.DEVICE_PREVIEW_TEST_RESULT, JSON.stringify(evidence, null, 2));
  if (process.env.DEVICE_PREVIEW_UI_CHECKPOINT) {
    await fs.writeFile(process.env.DEVICE_PREVIEW_UI_CHECKPOINT, 'ready');
    const deadline = Date.now() + 55000;
    while (Date.now() < deadline) {
      try { await fs.access(process.env.DEVICE_PREVIEW_UI_CHECKPOINT + '.continue'); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
  }
  await vscode.commands.executeCommand('devicePreview.closePreview');
  assert.equal(api.getLastPreview(), undefined, 'Close releases the floating preview');
  assert.equal(diffGroup.activeTab, diffTab, 'Closing preview preserves the diff');
}

module.exports = { run };
