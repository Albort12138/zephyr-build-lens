// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

async function waitFor(check, description) {
  const deadline = Date.now() + 20000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(check(), description);
}

async function run() {
  const root = process.env.DEVICE_PREVIEW_REVIEW_FIXTURE;
  const extension = vscode.extensions.getExtension('build-lens-local.zephyr-build-lens');
  const api = await extension.activate();
  const snapshot = vscode.Uri.file(path.join(root, 'snapshot.json'));
  await vscode.commands.executeCommand('devicePreview.selectSnapshot', snapshot);
  const source = vscode.Uri.file(path.join(root, 'driver.c'));
  const doc = await vscode.workspace.openTextDocument(source);
  await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(path.join(root, 'before.c')), source, 'Zephyr Build Lens Hover verification');
  await waitFor(() => vscode.window.activeTextEditor?.document === doc, 'Native diff modified-side editor active');
  const editor = vscode.window.activeTextEditor;
  const lines = doc.getText().split('\n');
  const line = lines.findIndex(value => value.startsWith('#define PMU_POWERCON_PARENT_DEFINE'));
  editor.selection = new vscode.Selection(line, 12, line, 12);
  editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenter);
  await new Promise(resolve => setTimeout(resolve, 800));
  const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
  const selected = editor.selection;
  const visible = [...editor.visibleRanges];
  const passive = await vscode.commands.executeCommand('vscode.executeHoverProvider', source, new vscode.Position(line, 12));
  assert.ok(passive.some(hover => hover.contents.some(content => content.value?.includes('Zephyr Build Lens'))), 'Public provider supplies actual build hover');
  // URI Inspect needs the native editor focused. A UI harness can opt in after
  // arranging physical focus; a provider API call alone does not establish it.
  let uriInspectProviderDelivery = false;
  if (process.env.DEVICE_PREVIEW_TEST_URI_INSPECT === '1') {
    const contextResult = await vscode.commands.executeCommand('devicePreview.previewSelection', source);
    assert.equal(contextResult?.presentation, 'hover');
    assert.ok(api.getLastHover().contents[0].value.includes('pmu_powercon_parent_init_0'));
    uriInspectProviderDelivery = true;
    await vscode.commands.executeCommand('devicePreview.dismissBuildHover');
  }
  const result = await vscode.commands.executeCommand('devicePreview.previewSelection');
  assert.equal(result.error, undefined);
  assert.equal(result.presentation, 'hover');
  await waitFor(() => api.getLastHover(), 'Native showHover requested provider content');
  const view = api.getLastHover();
  const content = view.contents.map(item => item.value).join('\n');
  assert.ok(content.indexOf('pmu_powercon_parent_init_0') < content.indexOf('pmu_powercon_children_0'));
  assert.ok(content.includes('0xffffffff (signed -1)'));
  assert.ok(content.includes('ldo0v8'));
  assert.ok(content.includes('/pmu'));
  assert.equal(result.snapshot, snapshot.fsPath);
  assert.ok(content.includes(vscode.env.language === 'zh-cn' ? '这不是永久固定' : 'not a permanent pin'));
  assert.equal(api.getLastPreview(), undefined, 'No detailed panel or native helper was opened');
  assert.deepEqual(vscode.window.tabGroups.all.flatMap(group => group.tabs), tabs, 'No new tabs');
  assert.deepEqual(editor.selection, selected, 'Source selection preserved');
  assert.deepEqual([...editor.visibleRanges], visible, 'Source viewport preserved');
  const focused = await vscode.commands.executeCommand('devicePreview.focusBuildHover', view.token);
  assert.deepEqual(focused, { focused: true, permanentPin: false });
  assert.equal(api.getLastHover().token, view.token, 'Focus retains existing card instead of reopening another anchor');
  const evidence = { hostVersion: vscode.version, hostLanguage: vscode.env.language, displayName: extension.packageJSON.displayName, nativeDiff: true, publicHoverProvider: true, publicShowHover: true, uriInspectProviderDelivery,
    noNewTabs: true, noDetailedPanel: true, focusCommand: focused, selectionPreserved: true, viewportPreserved: true,
    snapshot: result.snapshot, contents: content, truePersistentPin: false,
    limitation: 'Native hover may dismiss on source click, scroll or editor mouse leave; physical pointer retention is not an API assertion.' };
  if (process.env.DEVICE_PREVIEW_TEST_RESULT) await fs.writeFile(process.env.DEVICE_PREVIEW_TEST_RESULT, JSON.stringify(evidence, null, 2));
  if (process.env.DEVICE_PREVIEW_UI_CHECKPOINT) {
    await fs.writeFile(process.env.DEVICE_PREVIEW_UI_CHECKPOINT, 'ready');
    const deadline = Date.now() + 55000;
    while (Date.now() < deadline) {
      try { await fs.access(process.env.DEVICE_PREVIEW_UI_CHECKPOINT + '.continue'); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
  }
  const edit = new vscode.WorkspaceEdit();
  edit.insert(source, new vscode.Position(lines.length - 1, 0), '\n/* hover source drift */\n');
  await vscode.workspace.applyEdit(edit);
  await waitFor(() => !api.getLastHover(), 'Source changes dismiss invalid hover evidence');
  await doc.save();
  evidence.sourceEditDismissesHover = true;
  if (process.env.DEVICE_PREVIEW_TEST_RESULT) await fs.writeFile(process.env.DEVICE_PREVIEW_TEST_RESULT, JSON.stringify(evidence, null, 2));
}

module.exports = { run };
