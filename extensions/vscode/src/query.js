// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { resolveRuntime } = require('./runtime');
const { getTranslator, normalizeLanguage } = require('./l10n');

function documentHash(document) {
  return crypto.createHash('sha256').update(document.getText()).digest('hex');
}

// Return an async closure shared by every presentation. The outer function injects
// host services; the returned function binds one document/selection to one snapshot.
// Default/destructured parameters are explained in docs/JAVASCRIPT.zh-CN.md.
function createSelectionQuery({ vscode, context, exec, corePath, readSnapshot, chooseSnapshot, discoverSnapshot }) {
  // Completed models are presentation hints only. Every query still runs Python's
  // current compiler/input/review checks before returning its authoritative result.
  const pending = new Map();
  const completed = new Map();
  const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return async function query(document, selection, { interactive = false, snapshotPath: explicitSnapshot, onPreview } = {}) {
    const language = normalizeLanguage(vscode.env?.language);
    const t = getTranslator(language);
    if (document.uri.scheme !== 'file') throw new Error(t('Use workspace source or the modified diff side. Historical source needs its baseline snapshot.'));
    if (!vscode.workspace.isTrusted) throw new Error(t('Trust the workspace before running its compiler.'));
    const configuration = vscode.workspace.getConfiguration('devicePreview', document.uri);
    // Precedence: Hover request -> fixed setting -> manual choice -> integrated build.
    // A null discovery result means the user cancelled; undefined means no route exists.
    // Only an explicit interactive action may fall back to a file picker.
    let snapshotPath = explicitSnapshot || configuration.get('snapshot') || context.workspaceState.get('snapshot');
    if (!snapshotPath && discoverSnapshot) {
      snapshotPath = await discoverSnapshot(document, interactive);
      if (snapshotPath === null) return;
    }
    if (!snapshotPath && interactive) snapshotPath = await chooseSnapshot();
    if (!snapshotPath) return;
    // Hash the editor buffer, not just the saved file. Python rejects unsaved/mismatched
    // content, and the hash is checked again after await because edits may occur while the
    // child process runs. A completed Promise does not mean the editor stayed unchanged.
    const hash = documentHash(document);
    const snapshot = await readSnapshot(snapshotPath);
    const configuredPython = configuration.get('pythonPath', 'python3');
    const preferred = context.workspaceState.get('python') || (configuredPython !== 'python3' ? configuredPython : undefined);
    // VS Code uses zero-based positions and an exclusive selection end. The CLI uses
    // one-based inclusive line ranges. A selection ending at column zero excludes that line.
    const start = selection.start.line + 1;
    const end = selection.end.line + 1 - (!selection.isEmpty && selection.end.character === 0 ? 1 : 0);
    const unit = configuration.get('translationUnit');
    const snapshotDigest = digest(snapshot);
    const key = JSON.stringify([corePath(), snapshotPath, snapshotDigest, document.uri.fsPath,
      hash, start, end, unit, preferred]);
    if (onPreview && documentHash(document) === hash) {
      const saved = completed.get(key);
      const model = saved ? JSON.parse(saved) : {
        snapshot_id: snapshot.id, build: snapshot.build, devices: [], objects: {},
        selection: { file: document.uri.fsPath, start, end }, warnings: [],
        comparison: snapshot.comparison,
        identity: { snapshot_created_at: snapshot.created_at,
          application: snapshot.build.configuration?.APPLICATION_SOURCE_DIR },
      };
      model.preview = { phase: saved ? 'cached' : 'snapshot',
        previous_status: model.freshness?.status, previous_checked_at: model.freshness?.checked_at };
      model.freshness = { status: 'pending' };
      model.precision = 'previous_query_candidate_pending_validation';
      if (model.macro_trace) model.macro_trace = { ...model.macro_trace, tokens_match: null, pending_validation: true };
      model.snapshot_path = snapshotPath;
      model.uiLanguage = language;
      // This callback finishes before the slow runtime/query. Callers must keep the
      // pending label and guard cancellation/selection changes just like final results.
      await onPreview({ model, snapshot, snapshotPath, hash, configuration });
    }
    if (documentHash(document) !== hash) throw new Error(t('Source changed during the query. Save and preview again.'));
    const runtime = await resolveRuntime(snapshot, preferred, exec, language);
    const args = [corePath(), 'selection', '--snapshot', snapshotPath, '--file', document.uri.fsPath,
      '--start-line', String(start), '--end-line', String(Math.max(start, end)), '--document-sha256', hash];
    if (unit) args.push('--translation-unit', unit);
    // promisified execFile resolves to {stdout, stderr}; JSON.parse decodes only stdout.
    // UTF-8 is explicit on Windows too. This command preprocesses/reads artifacts; it does
    // not invoke west build. Buffers and timeouts bound the cost of an interactive query.
    const run = async argv => {
      const key = JSON.stringify([runtime.command, argv, snapshotDigest]);
      let child = pending.get(key);
      if (!child) {
        child = exec(runtime.command, argv, {
          maxBuffer: 32 * 1024 * 1024, timeout: 90000,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }, windowsHide: true,
        });
        pending.set(key, child);
      }
      try { return JSON.parse((await child).stdout); }
      finally { if (pending.get(key) === child) pending.delete(key); }
    };
    // Ambiguous DTS syntax may be resolved by an explicit saved-node selection. Retry
    // only that known diagnostic; compiler failures and unrelated errors must remain visible.
    const resolve = async () => {
      try { return await run(args); }
      catch (error) {
        const isDts = ['.dts', '.dtsi', '.overlay'].includes(path.extname(document.uri.fsPath).toLowerCase());
        if (!interactive || !isDts || !/node-path|Cannot resolve|several DTS nodes/.test(error.stderr || error.message)) throw error;
        const nodes = snapshot.devices.filter(device => device.node).map(device => ({
          label: device.node.path, description: (device.node.labels || []).join(', '),
          detail: t({ instantiated: 'Instantiated', disabled_in_built_dts: 'Disabled · not instantiated',
            not_instantiated_in_elf: 'No device object' }[device.state] || device.state || 'Not recorded'),
        }));
        const chosen = await vscode.window.showQuickPick(nodes, {
          title: t('Choose a Devicetree node'), placeHolder: t('Filter by saved path or node label'), matchOnDescription: true,
        });
        return chosen ? run([...args, '--node-path', chosen.label]) : undefined;
      }
    };
    const model = interactive ? await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: t('Zephyr Build Lens: resolving selection against build artifacts'),
    }, resolve) : await resolve();
    if (!model) return;
    if (documentHash(document) !== hash) throw new Error(t('Source changed during the query. Save and preview again.'));
    if (model.snapshot_id !== snapshot.id) throw new Error(t('Snapshot replaced during the query. Preview again.'));
    if (digest(await readSnapshot(snapshotPath)) !== snapshotDigest) throw new Error(t('Snapshot replaced during the query. Preview again.'));
    if (documentHash(document) !== hash) throw new Error(t('Source changed during the query. Save and preview again.'));
    const serialized = JSON.stringify(model);
    completed.delete(key);
    if (Buffer.byteLength(serialized) <= 8 * 1024 * 1024) completed.set(key, serialized);
    // Bound per-extension-host memory; closing VS Code discards these display hints.
    while (completed.size > 4 || [...completed.values()].reduce((size, value) => size + Buffer.byteLength(value), 0) > 16 * 1024 * 1024) {
      completed.delete(completed.keys().next().value);
    }
    model.snapshot_path = snapshotPath;
    model.runtime = runtime;
    model.uiLanguage = language;
    model.uiTheme = ({ 1: 'light', 2: 'dark', 3: 'highContrast', 4: 'highContrastLight' })[vscode.window.activeColorTheme?.kind] || 'dark';
    return { model, snapshot, snapshotPath, runtime, run, hash, configuration };
  };
}

module.exports = { createSelectionQuery, documentHash };
