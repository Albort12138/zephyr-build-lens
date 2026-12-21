// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveRuntime } = require('./runtime');
const { getTranslator } = require('./l10n');
const { inspectBuildDirectory } = require('./build-directory');
const { samePath } = require('./path-identity');

// An index stores one latest successful entry per absolute build directory. Filter
// by source workspace before offering boards; directory names or modification times
// are not sufficient identities. Re-read the index so an external Agent build is visible.
async function readIndex(workspace, source) {
  let index;
  try { index = JSON.parse(await fs.readFile(path.join(workspace, '.west', 'build-lens', 'index.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (index.schema !== 'zephyr-build-lens-index/1') throw new Error('Unsupported Build Lens index.');
  return Object.values(index.builds || {}).filter(entry => samePath(entry.source_workspace, source));
}

// The JS adapter only gathers choices, probes Python, invokes argv and saves VS Code
// workspaceState. Python alone edits west configuration and installs the stable runtime.
// Dependencies are passed as one object so tests can supply a small fake VS Code host.
function registerBuildIntegration({ vscode, context, exec, corePath, output, chooseSnapshot }) {
  const t = getTranslator(vscode.env?.language);
  const registrations = () => context.workspaceState.get('buildIntegrations') || [];

  // Only registrations known to this VS Code workspace participate in discovery.
  // An explicit build choice stays selected even when another board finishes later.
  // Passive Hover may return evidence or a diagnostic, but must not open a modal picker.
  async function discover(document) {
    const candidates = [];
    const folder = vscode.workspace.getWorkspaceFolder?.(document.uri)?.uri.fsPath;
    const sources = registrations().filter(item => folder && samePath(item.source, folder));
    for (const item of sources) {
      for (const entry of await readIndex(item.workspace, item.source)) {
        if (!candidates.some(candidate => samePath(candidate.snapshot, entry.snapshot))) candidates.push(entry);
      }
    }
    if (!candidates.length) {
      if (sources.length) throw new Error(t('No integrated snapshot yet. Run a normal west build first.'));
      return;
    }
    const selectedBuild = context.workspaceState.get('integratedBuild');
    const selected = candidates.find(entry => samePath(entry.build_directory, selectedBuild));
    if (selected) return selected.snapshot;
    if (selectedBuild) throw new Error(t('The selected build has no snapshot. Build it or choose another integrated build.'));
    if (candidates.length === 1) return candidates[0].snapshot;
    // Passive hover never silently switches between boards or asks a modal question.
    return { candidates };
  }

  async function pickBuild(candidates) {
    if (!candidates.length) {
      vscode.window.showInformationMessage(t('No integrated builds for this workspace. Choose a snapshot or connect a build.'));
      return;
    }
    const picked = await vscode.window.showQuickPick(candidates.map(entry => ({
      label: entry.board || t('Board not recorded'),
      description: [path.basename(entry.application || ''), entry.scope === 'uncommitted' ? t('Uncommitted changes') : entry.scope,
        entry.created_at].filter(Boolean).join(' · '),
      detail: entry.build_directory, entry,
    })), { title: t('Choose the build to inspect'), placeHolder: t('Filter by board, application or build path'),
      matchOnDescription: true, matchOnDetail: true });
    if (picked) {
      await context.workspaceState.update('integratedBuild', picked.entry.build_directory);
      return picked.entry.snapshot;
    }
  }

  // Interactive callers omit options; host tests may pass the same paths directly.
  // Workspace trust is required because configuration/preprocessing executes local tools.
  // The selected west workspace is the configuration scope, not merely the editor folder.
  async function manage(action, supplied) {
    if (!vscode.workspace.isTrusted) throw new Error(t('Trust the workspace before running its compiler.'));
    const options = supplied && typeof supplied === 'object' ? supplied : {};
    let source = options.source;
    if (!source) {
      const folders = vscode.workspace.workspaceFolders || [];
      if (folders.length === 1) source = folders[0].uri.fsPath;
      else {
        const folder = await vscode.window.showWorkspaceFolderPick();
        if (!folder) return;
        source = folder.uri.fsPath;
      }
    }
    let workspace = options.workspace || registrations().find(item => samePath(item.source, source))?.workspace;
    if (!workspace) {
      // Worktrees can live outside the west workspace. Remember an explicit selection.
      const picked = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: false,
        canSelectFolders: true, title: t('Select the west workspace containing .west'),
        openLabel: t('Use this west workspace') });
      if (!picked) return;
      workspace = picked[0].fsPath;
    }
    let build = options.buildDirectory;
    if (action === 'enable' && build === undefined) {
      const selected = await vscode.window.showQuickPick([
        { label: t('Connect an existing build'), description: t('Select a directory with CMakeCache.txt'), existing: true },
        { label: t('Enable for future builds'), description: t('Create a snapshot on the next build'), existing: false },
      ], { title: t('Build integration'), placeHolder: t('Uncommitted changes · {0}', workspace) });
      if (!selected) return;
      if (selected.existing) {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: false,
          canSelectFolders: true, title: t('Select the build directory containing CMakeCache.txt') });
        if (!picked) return;
        build = picked[0].fsPath;
      }
    }
    const configuration = vscode.workspace.getConfiguration('devicePreview', vscode.Uri.file(source));
    const configured = configuration.get('pythonPath', 'python3');
    const preferred = context.workspaceState.get('python') || (configured !== 'python3' ? configured : undefined);
    let values = {};
    if (build) {
      const inspected = await inspectBuildDirectory(build, source, vscode.env?.language);
      let selected = inspected.build;
      if (!selected) {
        // Reports may describe several boards/profiles. Confirm a real build rather
        // than treating an arbitrary report folder as a cache or silently choosing one.
        const picked = await vscode.window.showQuickPick(inspected.candidates.map(candidate => ({
          label: `${candidate.configuration.BOARD || candidate.configuration.CACHED_BOARD || '?'} · ${path.basename(candidate.directory)}`,
          description: candidate.directory,
          detail: t('Referenced by snapshot: {0}', candidate.snapshots.join(', ')), candidate,
        })), { title: t('This is a snapshot/report folder. Choose the actual build to connect'), matchOnDescription: true, matchOnDetail: true });
        if (!picked) return;
        selected = picked.candidate;
      }
      build = selected.directory;
      values = selected.configuration;
    }
    // execFile receives a program and argv separately; shell quoting is not used here.
    // stdout is the Python JSON response; stderr is reserved for actionable diagnostics.
    // --cmake-only, if requested, is performed by Python, never by an editor save event.
    const runtime = await resolveRuntime({ build: { configuration: values } }, preferred, exec, vscode.env?.language);
    const args = [path.join(path.dirname(corePath()), 'build_integration.py'), action, '--source', source, '--workspace', workspace];
    if (build) args.push('--build-dir', build);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
      title: t('Zephyr Build Lens: updating workspace build integration') }, async () => {
      const result = await exec(runtime.command, args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024,
        cwd: workspace, env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', ZEPHYR_BASE: source }, windowsHide: true });
      return JSON.parse(result.stdout);
    });
    // Persist routing only after the backend returns successfully. Clear an old manual
    // snapshot choice so future queries follow this build's index; leave fixed user settings
    // untouched because they are an explicit higher-priority choice.
    const current = registrations().filter(item => !samePath(item.source, source));
    if (action === 'enable') current.push({ source, workspace });
    await context.workspaceState.update('buildIntegrations', current);
    if (action === 'enable') await context.workspaceState.update('snapshot', undefined);
    if (build && action === 'enable') await context.workspaceState.update('integratedBuild', build);
    output.appendLine(JSON.stringify(result, null, 2));
    vscode.window.showInformationMessage(t(action === 'enable'
      ? 'Build integration enabled for west workspace: {0}. Next normal build creates the snapshot. Review scope: uncommitted.'
      : 'Build integration disabled for west workspace: {0}. Saved snapshots are retained.', workspace));
    return result;
  }

  for (const action of ['enable', 'disable']) {
    context.subscriptions.push(vscode.commands.registerCommand(`devicePreview.${action}BuildIntegration`, async options => {
      try { return await manage(action, options); }
      catch (error) {
        const message = error.stderr?.trim() || error.message;
        output.appendLine(message);
        vscode.window.showErrorMessage('Zephyr Build Lens: ' + message);
        return { error: message };
      }
    }));
  }
  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.useIntegratedBuild', async () => {
    const document = vscode.window.activeTextEditor?.document;
    if (!document) return;
    const folder = vscode.workspace.getWorkspaceFolder?.(document.uri)?.uri.fsPath;
    const entries = [];
    for (const item of registrations().filter(item => samePath(item.source, folder))) entries.push(...await readIndex(item.workspace, item.source));
    const picked = await pickBuild(entries);
    if (picked) await context.workspaceState.update('snapshot', undefined);
    return picked;
  }));
  return async (document, interactive) => {
    const found = await discover(document);
    if (typeof found === 'string') return found;
    if (found?.candidates) {
      if (interactive) return (await pickBuild(found.candidates)) || null;
      throw new Error(t('Multiple builds are available. Run Zephyr Build Lens: Choose Integrated Build…'));
    }
  };
}

module.exports = { registerBuildIntegration, readIndex };
