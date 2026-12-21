// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';

// This file runs in the Node.js extension host, not in the Webview browser.
// VS Code injects the vscode module; fs/path/child_process are Node built-ins.
// The Python core owns build evidence; this adapter owns editor events and views.
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { renderPanel } = require('./render');
const { inspectPython } = require('./runtime');
const { createSelectionQuery } = require('./query');
const { registerBuildHover } = require('./hover');
const { getTranslator } = require('./l10n');
const { registerBuildIntegration } = require('./build-integration');
const { pathKey } = require('./path-identity');
const exec = promisify(execFile);

// Module-level state belongs to this extension-host instance. One inspector is reused
// across selections; its listeners and timer must be released before replacing its model.
let lastPreview;
let previewPanel;
let previewPresentation;
let releasePreview = () => {};
let openingPreview = false;

// Both adapters invoke the same package. The VSIX vendors it under core/;
// development reads src/ from the repository without installing into VS Code.
function corePath() {
  const bundled = path.join(__dirname, '..', 'core', 'zephyr_build_lens', 'cli.py');
  return require('node:fs').existsSync(bundled) ? bundled
    : path.join(__dirname, '..', '..', '..', 'src', 'zephyr_build_lens', 'cli.py');
}

// Validate the file selected by the user before any compiler process is launched.
// async returns a Promise; await yields while Node reads the file. JSON.parse then
// turns protocol text into an ordinary JavaScript object.
async function readSnapshot(filename) {
  const t = getTranslator(vscode.env?.language);
  if (!path.isAbsolute(filename)) throw new Error(t('Choose an absolute snapshot.json path.'));
  const snapshot = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (snapshot.schema !== 'zephyr-device-preview/1') throw new Error(t('Unsupported snapshot schema.'));
  if (!snapshot.build?.directory || !snapshot.objects || !Array.isArray(snapshot.devices)) {
    throw new Error(t('Incomplete build snapshot.'));
  }
  return snapshot;
}

// VS Code calls activate once when an activation event first requires this extension.
// context.subscriptions owns registrations/resources and disposes them on deactivation.
// Handlers are registered here; their bodies run later in response to user/editor events.
function activate(context) {
  const t = getTranslator(vscode.env?.language);
  const output = vscode.window.createOutputChannel('Zephyr Build Lens');
  context.subscriptions.push(output);
  output.appendLine(JSON.stringify({ event: 'extension.activate', hostVersion: vscode.version,
    extensionVersion: context.extension?.packageJSON.version, platform: process.platform }));

  // Manual snapshot selection is persisted per VS Code workspace. It is separate from
  // an indexed build selection, and a fixed devicePreview.snapshot setting still wins.
  async function chooseSnapshot(uri) {
    let filename = uri?.fsPath;
    if (!filename) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false, title: t('Choose a build snapshot'), filters: { [t('Build snapshot')]: ['json'] },
        openLabel: t('Use this build snapshot'),
      });
      if (!picked) return;
      filename = picked[0].fsPath;
    }
    const snapshot = await readSnapshot(filename);
    await context.workspaceState.update('snapshot', filename);
    vscode.window.setStatusBarMessage(`Zephyr Build Lens: ${snapshot.build.board}`, 5000);
    return filename;
  }

  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.selectSnapshot', chooseSnapshot));
  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.selectPython', async (value) => {
    const selected = typeof value === 'string' ? value : await vscode.window.showInputBox({
      title: t('Choose a Python interpreter'), prompt: t('Python 3.12 interpreter with pyelftools'), value: 'python3',
    });
    if (selected) {
      try {
        await inspectPython(selected, exec, vscode.env?.language);
        await context.workspaceState.update('python', selected);
        vscode.window.setStatusBarMessage('Zephyr Build Lens Python: ' + selected, 5000);
      } catch (error) { vscode.window.showErrorMessage(error.message); }
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.closePreview', () => {
    previewPanel?.dispose();
  }));

  // Each registration helper returns a closure over its dependencies and workspace state.
  // query is shared by passive Hover, explicit Inspect, and full Details: all three must
  // use the same snapshot precedence, source hash and Python request protocol.
  const discoverSnapshot = registerBuildIntegration({ vscode, context, exec, corePath, output, chooseSnapshot });
  const query = createSelectionQuery({ vscode, context, exec, corePath, readSnapshot, chooseSnapshot, discoverSnapshot });
  const hover = registerBuildHover({ vscode, context, query, output, readSnapshot,
    openDetails: request => openDetails(undefined, request) });

  // Details accepts a captured Inspect request or a retained Hover token, even when
  // embedded diffs expose no TextEditor. Without either, use the active selection.
  // Allow one pending open so clicks cannot race to replace the shared panel.
  async function openDetails(token, captured, focus) {
    if (openingPreview) return;

    const request = captured || (typeof token === 'string' ? hover.getRequest(token) : undefined);
    if (typeof token === 'string' && !request) return;
    const editor = request?.editor || vscode.window.activeTextEditor;
    const document = request?.document || editor?.document;
    if (!document) return;
    if (document.uri.scheme !== 'file') {
      vscode.window.showInformationMessage(t('Use workspace source or the modified diff side. Historical source needs its baseline snapshot.'));
      return;
    }
    const source = document.uri.fsPath;
    const selection = request?.selection || editor.selection;
    const sourceHash = crypto.createHash('sha256').update(document.getText()).digest('hex');
    output.appendLine(JSON.stringify({ event: 'details.target', source,
      line: selection.start.line + 1, retained: !!request, editorExposed: !!request?.editor }));
    try {
      openingPreview = true;
      if (request && sourceHash !== request.hash) throw new Error(t('Source changed. Preview again.'));
      const result = await query(document, selection, { interactive: true, snapshotPath: request?.snapshotPath });
      if (!result) return;
      const { model, snapshot, snapshotPath, runtime, run, hash, configuration } = result;
      // Hover command arguments select only identities present in the fresh model.
      if (focus && typeof token === 'string') {
        if (typeof focus.path === 'string' && (model.all_devices || model.devices).some(d => d.node?.path === focus.path)) {
          model.focus_path = focus.path;
        }
        if (typeof focus.object === 'string' && Object.hasOwn(model.objects, focus.object)) model.focus_object = focus.object;
      }
      const title = model.selection.macro?.name || model.selected_path;
      const requested = configuration.get('presentation', 'auto');
      const available = requested === 'auto' || requested === 'floating' ? await vscode.commands.getCommands(true) : [];
      const presentation = requested === 'auto'
        ? (available.includes('workbench.action.moveEditorToNewWindow') ? 'floating' : 'editor') : requested;
      if (presentation === 'quickLook' && process.platform !== 'darwin') {
        throw new Error(t('Quick Look requires macOS. Choose floating or editor presentation on this host.'));
      }
      if (presentation === 'quickLook' && vscode.env.remoteName) {
        throw new Error(t('Native Quick Look requires local macOS. Set devicePreview.presentation to floating for remote workspaces.'));
      }
      if (presentation === 'floating') {
        if (!available.includes('workbench.action.moveEditorToNewWindow')) {
          throw new Error(t('This host does not support floating editor windows. Use desktop VS Code or set devicePreview.presentation to editor.'));
        }
      }
      if (previewPanel && previewPresentation !== presentation) previewPanel.dispose();
      const reused = Boolean(previewPanel);
      const panel = previewPanel || (presentation === 'quickLook'
        ? await require('./quicklook').createQuickLookPanel(`Zephyr Build Lens · ${title}`, output, undefined, vscode.env?.language)
        : vscode.window.createWebviewPanel('devicePreview.instances',
          `Zephyr Build Lens · ${title}`, vscode.ViewColumn.Beside,
          { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true }));
      if (!reused) {
        try {
          if (presentation === 'floating') {
            await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
          }
        } catch (error) {
          panel.dispose();
          throw new Error(t('Cannot open floating inspector: {0}', error.message));
        }
        previewPanel = panel;
        previewPresentation = presentation;
        vscode.commands.executeCommand('setContext', 'devicePreview.quickLookVisible', presentation === 'quickLook');
        panel.onDidDispose(() => {
          if (previewPanel === panel) {
            releasePreview();
            releasePreview = () => {};
            previewPanel = undefined;
            vscode.commands.executeCommand('setContext', 'devicePreview.quickLookVisible', false);
            lastPreview = undefined;
          }
        });
        context.subscriptions.push(panel);
      } else {
        releasePreview();
        panel.title = `Zephyr Build Lens · ${title}`;
        panel.reveal(undefined, true);
      }
      model.presentation = presentation;
      lastPreview = { model, panel, snapshotPath, presentation, reused, ready: false };
      output.appendLine(JSON.stringify({ macro: model.selection.macro?.name, node: model.selected_path, board: model.build.board,
        snapshot: snapshotPath, devices: model.devices.length, precision: model.precision }));

      // The Webview may request source navigation, but it cannot authorize arbitrary paths.
      // Collect the selected file and locations actually present in this model, then validate
      // incoming messages against that allow-list in the extension host.
      const allowed = new Set([source]);
      function locations(value) {
        if (!value || typeof value !== 'object') return;
        if (value.source?.path) allowed.add(value.source.path);
        Object.values(value).forEach(locations);
      }
      locations(model.objects);
      for (const call of model.invocations || []) allowed.add(call.source.path);
      for (const device of model.all_devices || []) {
        for (const source of device.node?.sources || []) allowed.add(source.path);
      }
      const messages = panel.webview.onDidReceiveMessage(async message => {
        if (message?.type === 'selection-highlighted' && lastPreview?.panel === panel) lastPreview.highlighted = message;
        if (message?.type === 'ready' && lastPreview?.panel === panel) {
          lastPreview.ready = true; lastPreview.renderedTree = message.tree; lastPreview.rendered = message;
        }
        if (message?.type === 'close-preview') panel.dispose();
        if (message?.type === 'source' && typeof message.path === 'string' && allowed.has(message.path)) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(message.path));
          const line = Math.max(0, Math.min(doc.lineCount - 1, Number(message.line || 1) - 1));
          const visible = vscode.window.visibleTextEditors.find(item =>
            item.document.uri.scheme === 'file' && item.document.uri.fsPath === message.path);
          if (presentation === 'quickLook' && visible) {
            visible.selection = new vscode.Selection(line, 0, line, 0);
            visible.revealRange(visible.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            return;
          }
          await vscode.window.showTextDocument(doc, { viewColumn: editor?.viewColumn || vscode.ViewColumn.One,
            selection: new vscode.Range(line, 0, line, 0), preserveFocus: false });
        }
      });
      let checking = false;
      const current = () => lastPreview?.model === model;
      const observedInputs = new Map(Object.entries(snapshot.inputs.files).map(([filename, value]) => [pathKey(filename), value]));
      observedInputs.set(pathKey(source), hash);
      function editorInputsChanged() {
        // Disk verification cannot see unsaved buffers. Include the retained diff
        // document even when the host does not expose it as a visible TextEditor.
        const documents = new Set([document, ...(vscode.workspace.textDocuments || [])]);
        for (const doc of documents) {
          if (doc.isClosed || doc.uri.scheme !== 'file') continue;
          const expected = observedInputs.get(pathKey(doc.uri.fsPath));
          if (expected && crypto.createHash('sha256').update(doc.getText()).digest('hex') !== expected) return true;
        }
        return false;
      }
      model.editor_inputs_changed = editorInputsChanged();
      async function publishFreshness(status) {
        if (current()) await panel.webview.postMessage({ type: 'freshness', status,
          editor_inputs_changed: editorInputsChanged() });
      }
      // The timer checks content identities; it never compiles. verify deliberately exits
      // with code 2 for stale evidence, so a rejected exec Promise can still contain valid JSON.
      // current() prevents a late response from updating a panel now displaying another model.
      async function checkFreshness() {
        if (checking || !panel.visible || !current()) return;
        checking = true;
        try {
          const status = await run([corePath(), 'verify', snapshotPath]);
          await publishFreshness(status);
        } catch (error) {
          // verify deliberately exits 2 on stale; its stdout still carries the status.
          if (!current()) return;
          try { await publishFreshness(JSON.parse(error.stdout)); }
          catch { await panel.webview.postMessage({ type: 'status-error', text: t('Cannot verify snapshot. See Output.') }); }
        } finally { checking = false; }
      }
      const interval = setInterval(checkFreshness, 10000);
      // Selection messages carry source content identity as well as line bounds. Only an
      // unchanged document may highlight the confirmed macro fragments recorded by Python;
      // line overlap alone cannot prove that current source generated a saved object.
      const selectedRange = vscode.window.onDidChangeTextEditorSelection(event => {
        if (event.textEditor.document.uri.scheme !== 'file' || event.textEditor.document.uri.fsPath !== source) return;
        const range = event.selections[0];
        if (!range) return;
        const currentHash = crypto.createHash('sha256').update(event.textEditor.document.getText()).digest('hex');
        panel.webview.postMessage({ type: 'source-selection', snapshot_id: model.snapshot_id,
          path: source, start: range.start.line + 1,
          end: range.end.line + 1 - (!range.isEmpty && range.end.character === 0 ? 1 : 0),
          valid: currentHash === hash });
      });
      const changed = vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document.uri.scheme === 'file' && observedInputs.has(pathKey(event.document.uri.fsPath))) {
          panel.webview.postMessage({ type: 'dirty-source', dirty: editorInputsChanged() });
        }
      });
      // Replacing/disposal of the panel must also stop this model's timer and listeners.
      // The returned Disposable objects behave like closeable subscriptions, not UI widgets.
      releasePreview = () => {
        clearInterval(interval); messages.dispose(); changed.dispose(); selectedRange.dispose();
      };
      panel.webview.html = renderPanel(model, crypto.randomBytes(24).toString('hex'));
      return { macro: model.selection.macro?.name, node: model.selected_path, devices: model.devices.length };
    } catch (error) {
      const message = error.stderr?.trim() || error.message;
      output.appendLine(message);
      vscode.window.showErrorMessage(`Zephyr Build Lens: ${message}`);
      return { error: message };
    } finally { openingPreview = false; }
  }
  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.openDetails', (token, focus) => openDetails(token, undefined, focus)));
  return { getLastPreview: () => lastPreview, getLastHover: hover.getLastHover };
}

function deactivate() { previewPanel?.dispose(); lastPreview = undefined; }

module.exports = { activate, deactivate };
