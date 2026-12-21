// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const crypto = require('node:crypto');
const { documentHash } = require('./query');
const { getTranslator } = require('./l10n');
const { renderBuildHover, commands, text } = require('./hover-content');
const { samePath } = require('./path-identity');

// Automatic Hover activates only over the macro name on a #define line. Explicit
// Inspect can select a continued macro body or a DTS node and uses the same query.
function macroNameAt(document, position) {
  const line = document.lineAt(position.line).text;
  const match = /^\s*#\s*define\s+([A-Za-z_]\w*)/.exec(line);
  if (!match) return;
  const start = line.indexOf(match[1], line.indexOf('define') + 6);
  return position.character >= start && position.character <= start + match[1].length
    ? { name: match[1], start, end: start + match[1].length } : undefined;
}

// A Hover is Markdown supplied to VS Code, not our HTML page. Retained requests have
// random tokens, content hashes and a short lifetime so command links cannot silently
// operate on a different editor state. This module owns the token/request lifecycle.
function registerBuildHover({ vscode, context, query, output, readSnapshot, openDetails }) {
  const t = getTranslator(vscode.env?.language);
  const records = new Map();
  let armed;
  let lastHover;
  let pending;
  let capture;
  let generation = 0;
  const sameSelection = (a, b) => ['start', 'end'].every(edge =>
    a[edge].line === b[edge].line && a[edge].character === b[edge].character);
  const digest = snapshot => crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  const log = (event, document, extra = {}) => output.appendLine(JSON.stringify({
    event, time: new Date().toISOString(), source: document?.uri.fsPath, scheme: document?.uri.scheme, ...extra,
  }));
  const settings = document => {
    const own = vscode.workspace.getConfiguration('devicePreview', document.uri);
    const editor = vscode.workspace.getConfiguration('editor', document.uri);
    return { automatic: own.get('hover.enabled', true), presentation: own.get('presentation', 'auto'),
      inspectPresentation: own.get('inspect.presentation', 'hover'),
      editorEnabled: editor.get('hover.enabled'), editorDelay: editor.get('hover.delay'),
      sticky: editor.get('hover.sticky') };
  };
  const sameResource = (left, right) => left?.scheme === right?.scheme
    && (left?.scheme === 'file' ? samePath(left.fsPath, right.fsPath) : left?.toString() === right?.toString());
  const inspectDetails = document => vscode.workspace.getConfiguration('devicePreview', document.uri)
    .get('inspect.presentation', 'hover') === 'details';
  // Reject expired or edited-source requests before following a Hover action. This
  // only validates the saved request; it does not establish fresh whole-build provenance.
  function getRequest(token) {
    const record = records.get(token);
    if (!record || Date.now() - record.created > 300000) return;
    if (record.document.isClosed || documentHash(record.document) !== record.hash) return;
    return record;
  }
  // Trust only the known command IDs used by this Markdown. Raw compiler/object text
  // is escaped by hover-content.js and must never become an arbitrary command link.
  function message(value) {
    const markdown = new vscode.MarkdownString(value);
    markdown.isTrusted = { enabledCommands: commands };
    markdown.supportHtml = false;
    return markdown;
  }
  // Keep a bounded map rather than storing a full snapshot in command URI arguments.
  // The token points to a model plus exact editor/range; the digest detects file replacement.
  function retain(result, document, selection, editor) {
    const token = crypto.randomBytes(16).toString('hex');
    const record = { ...result, document, editor, selection, created: Date.now(), snapshotDigest: digest(result.snapshot) };
    records.set(token, record);
    while (records.size > 12) records.delete(records.keys().next().value);
    return { token, record };
  }
  function hoverFor(entry, position) {
    const { record, token } = entry;
    const document = record.document;
    const name = macroNameAt(document, position);
    const macro = record.model?.selection?.macro;
    const start = macro?.start ? macro.start - 1 : record.selection.start.line;
    const end = macro?.end ? macro.end - 1 : record.selection.end.line;
    // Explicit Inspect covers the selected declaration, including continued macro
    // bodies. A point range makes small pointer movements leave the anchor instantly.
    const range = record.explicit
      ? new vscode.Range(start, 0, end, document.lineAt(end).text.length)
      : new vscode.Range(position.line, name?.start ?? position.character,
        position.line, name?.end ?? position.character);
    const value = record.loading
      ? '**' + text(name?.name || t('Resolving build output…')) + '**  \nZephyr Build Lens\n\n' +
        (name?.name ? t('Resolving build output…') + ' · ' : '') + '[' + t('Cancel') + '](command:devicePreview.dismissBuildHover)'
      : renderBuildHover(record.model, token, vscode.env?.language);
    const hover = new vscode.Hover(message(value), range);
    lastHover = { token, model: record.model, document, loading: !!record.loading, contents: hover.contents, range, focused: false };
    return hover;
  }
  // An armed request comes from explicit Inspect: show it once at the existing anchor.
  // Otherwise perform a passive query. Cancellation may arrive while awaiting Python;
  // checking it afterward avoids presenting a response for an abandoned Hover request.
  async function provideHover(document, position, cancellation) {
    if (capture) log('inspect.provider', document, { line: position.line + 1,
      requestedSource: capture.uri?.fsPath, cancelled: cancellation.isCancellationRequested });
    // Multi-file diff editors can provide document/position without exposing a
    // TextEditor. Capture this public provider context for explicit Inspect too.
    if (capture && (!capture.uri || sameResource(capture.uri, document.uri))) {
      if (cancellation.isCancellationRequested || document.uri.scheme !== 'file' || !vscode.workspace.isTrusted) return;
      if (capture.claimed) return;
      capture.claimed = true;
      // A different editor can show the same document at another cursor. Retain
      // its selection only when it is active and contains the provider position.
      const active = vscode.window.activeTextEditor;
      const contains = active?.document === document && active.selection.contains?.(position);
      const editor = contains ? active : undefined;
      const selection = editor?.selection || new vscode.Selection(position, position);
      const intent = capture;
      intent.finish({ document, selection, editor });
      // Details only needs the focused editor's source context. Complete this
      // provider before the slow query; its cancellation cannot discard Details.
      if (inspectDetails(document)) { intent.presented(false); return; }
      // Return the final card through this original provider invocation. Reopening
      // Hover can target another embedded editor after asynchronous focus changes.
      try {
        const entry = await intent.content;
        const cancelled = cancellation.isCancellationRequested;
        const valid = !!entry && !!getRequest(entry.token);
        log('inspect.providerReturn', document, { line: position.line + 1,
          cancelled, hasContent: !!entry, requestValid: valid, elapsedMs: Date.now() - intent.started });
        if (cancelled || !valid) return;
        const hover = hoverFor(entry, position);
        intent.presented(true);
        return hover;
      } finally { intent.presented(false); }
    }
    if (armed && armed.record.document === document && Date.now() - armed.record.created < 5000) {
      const entry = armed;
      armed = undefined;
      return hoverFor(entry, position);
    }
    // Do not start another expensive passive query while explicit Inspect owns
    // the card. Requests already in flight are coalesced by query.js.
    if (pending || capture) return;
    const configuration = vscode.workspace.getConfiguration('devicePreview', document.uri);
    if (configuration.get('hover.enabled', true) === false || !macroNameAt(document, position)) return;
    if (document.uri.scheme !== 'file' || !vscode.workspace.isTrusted) return;
    const editor = vscode.window.visibleTextEditors.find(item => item.document === document);
    const selection = new vscode.Selection(position, position);
    const observedGeneration = generation;
    const hash = documentHash(document);
    log('hover.query', document, { line: position.line + 1, editorExposed: !!editor,
      activeSource: vscode.window.activeTextEditor?.document.uri.fsPath });
    try {
      const result = await query(document, selection);
      log('hover.providerReturn', document, { line: position.line + 1,
        cancelled: cancellation.isCancellationRequested, hasContent: !!result,
        generationMatches: observedGeneration === generation, documentClosed: !!document.isClosed,
        sourceUnchanged: documentHash(document) === hash });
      if (cancellation.isCancellationRequested || observedGeneration !== generation || document.isClosed || documentHash(document) !== hash) return;
      if (!result) return new vscode.Hover(message('**' + text(t('No snapshot selected')) + '**  \nZephyr Build Lens\n\n[' +
        t('Choose a build snapshot') + '](command:devicePreview.selectSnapshot)'));
      log('hover.result', document, { line: position.line + 1, snapshot: result.snapshotPath,
        devices: result.model.devices.length, invocations: result.model.invocations?.length });
      return hoverFor(retain(result, document, selection, editor), position);
    } catch (error) {
      if (cancellation.isCancellationRequested || observedGeneration !== generation) return;
      log('hover.failed', document, { line: position.line + 1, error: error.message });
      output.appendLine(error.stderr || error.message);
      return new vscode.Hover(message('**' + t('Cannot resolve selection') + '**  \nZephyr Build Lens\n\n' + text(error.stderr || error.message)));
    }
  }
  const selectors = [
    { scheme: 'file', language: 'c' }, { scheme: 'file', language: 'cpp' },
    { scheme: 'file', pattern: '**/*.{dts,dtsi,overlay}' },
  ];
  context.subscriptions.push(vscode.languages.registerHoverProvider(selectors, { provideHover }));
  // Register a callback, do not run it during activation. The callback captures the
  // selection before await, asks VS Code to show native Hover, and returns small evidence
  // used by host tests. Details mode shares the full inspector's existing query.
  context.subscriptions.push(vscode.commands.registerCommand('devicePreview.previewSelection', async resource => {
    if (pending || capture) return;
    generation += 1;
    const observedGeneration = generation;
    const uri = resource?.scheme ? resource : undefined;
    if (!vscode.workspace.isTrusted || uri && uri.scheme !== 'file') {
      vscode.window.showErrorMessage(t('Use trusted workspace source or the modified diff side.'));
      return;
    }
    let editor = !uri ? vscode.window.activeTextEditor : undefined;
    let document = editor?.document;
    let selection = editor?.selection;
    let delivery;
    if (!document) {
      // editor/context supplies a URI but no selection. Ask the focused native
      // editor to invoke our provider; never borrow another editor's cursor.
      let finish;
      const target = new Promise(resolve => { finish = resolve; });
      let deliver, presented;
      const content = new Promise(resolve => { deliver = resolve; });
      const shown = new Promise(resolve => { presented = resolve; });
      const intent = { uri, finish, content, deliver, shown, presented, started: Date.now() };
      capture = intent;
      const timeout = setTimeout(() => finish(undefined), 2500);
      try {
        await vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', true);
        await vscode.commands.executeCommand('editor.action.hideHover');
        // Some hosts wait for provider completion. Start the native action without
        // awaiting it so the captured provider can wait for our query result.
        vscode.commands.executeCommand('editor.action.showHover', { focus: 'autoFocusImmediately' })
          .catch(error => finish({ error }));
        const context = await target;
        if (context?.error) throw context.error;
        if (!context || generation !== observedGeneration) {
          log('inspect.noProviderContext', undefined, { requestedSource: uri?.fsPath });
          if (generation === observedGeneration) vscode.window.showErrorMessage(t('Cannot obtain the selection from this diff editor. Hover the macro name and use Details.'));
          return;
        }
        ({ document, selection, editor } = context);
        delivery = intent;
      } catch (error) {
        log('inspect.captureFailed', undefined, { requestedSource: uri?.fsPath, error: error.message });
        if (generation === observedGeneration) {
          lastHover = undefined;
          vscode.window.showErrorMessage('Zephyr Build Lens: ' + error.message);
        }
        return;
      } finally {
        clearTimeout(timeout);
        if (capture === intent) capture = undefined;
        if (!delivery) intent.deliver(undefined);
        if (!document && generation === observedGeneration) {
          lastHover = undefined;
          await vscode.commands.executeCommand('editor.action.hideHover');
        }
        await vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', false);
      }
    }
    if (generation !== observedGeneration) return;
    log('inspect.target', document, { line: selection.start.line + 1, editorExposed: !!editor,
      settings: settings(document),
      activeSource: vscode.window.activeTextEditor?.document.uri.fsPath });
    if (inspectDetails(document)) {
      delivery?.deliver(undefined);
      armed = undefined;
      lastHover = undefined;
      const hash = documentHash(document);
      await vscode.commands.executeCommand('editor.action.hideHover');
      if (generation !== observedGeneration) return;
      return openDetails({ document, editor, selection, hash });
    }
    const request = { document, editor, selection, delivery, hash: documentHash(document), created: Date.now(), loading: true, explicit: true };
    pending = request;
    // Original provider delivery keeps its captured editor. Recovery commands
    // target the active editor, which must still match after each await.
    const current = () => pending === request && !document.isClosed && documentHash(document) === request.hash
      && (!editor || sameSelection(editor.selection, selection)
        && ((uri && delivery) || vscode.window.activeTextEditor === editor));
    async function abandon() {
      delivery?.deliver(undefined);
      if (pending !== request) return;
      armed = undefined; lastHover = undefined;
      await vscode.commands.executeCommand('editor.action.hideHover');
    }
    async function display(result) {
      if (!current()) return;
      request.snapshot = result.snapshot;
      const entry = retain(result, document, selection, editor);
      entry.record.explicit = true;
      if (delivery) { delivery.deliver(entry); return; }
      armed = entry;
      await vscode.commands.executeCommand('editor.action.hideHover');
      if (!current()) { await abandon(); return; }
      await vscode.commands.executeCommand('editor.action.showHover', { focus: 'autoFocusImmediately' });
    }
    try {
      if (!vscode.workspace.isTrusted || document.uri.scheme !== 'file') {
        throw new Error(t('Use trusted workspace source or the modified diff side.'));
      }
      await vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', true);
      if (!delivery) {
        armed = { record: request };
        await vscode.commands.executeCommand('editor.action.hideHover');
        await vscode.commands.executeCommand('editor.action.showHover', { focus: 'autoFocusImmediately' });
      }
      const result = await query(document, selection, { interactive: true,
        onPreview: delivery ? undefined : display });
      if (!current()) { await abandon(); return; }
      if (!result) {
        armed = undefined; lastHover = undefined;
        await vscode.commands.executeCommand('editor.action.hideHover');
        return;
      }
      log('inspect.result', document, { line: selection.start.line + 1, snapshot: result.snapshotPath,
        devices: result.model.devices.length, invocations: result.model.invocations?.length });
      await display(result);
      if (delivery) {
        const shown = await delivery.shown;
        // Provider return is observable; the public API exposes no native visibility event.
        log('inspect.delivery', document, { line: selection.start.line + 1,
          providerReturned: shown, elapsedMs: Date.now() - delivery.started });
        if (shown || !editor || vscode.window.activeTextEditor !== editor || !current()) {
          return { presentation: shown ? 'hover' : 'dismissed', devices: result.model.devices.length,
            snapshot: result.snapshotPath };
        }
        // Context menus and pointer movement can cancel the capture provider while
        // Python resolves the build. Reuse its finished result only in the same
        // active editor/selection; embedded editors without a public TextEditor
        // cannot be safely re-targeted. Explicit dismissal invalidates current().
        log('inspect.reopen', document, { line: selection.start.line + 1, reason: 'capture_cancelled' });
        delivery = undefined;
        await display(result);
      }
      // showHover returns before all native providers finish delivering content.
      // Re-focus after our content is handed back; mouse motion then cannot treat
      // the explicitly opened card as an unfocused passive hover.
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current()) { await abandon(); return; }
      await vscode.commands.executeCommand('editor.action.showHover', { focus: 'autoFocusImmediately' });
      if (lastHover) lastHover.focused = true;
      return { presentation: 'hover', devices: result.model.devices.length, snapshot: result.snapshotPath };
    } catch (error) {
      if (pending !== request) return;
      armed = undefined; lastHover = undefined;
      await vscode.commands.executeCommand('editor.action.hideHover');
      const detail = error.stderr?.trim() || error.message;
      output.appendLine(detail);
      vscode.window.showErrorMessage('Zephyr Build Lens: ' + detail);
      return { error: detail };
    } finally {
      delivery?.deliver(undefined);
      if (pending === request) {
        pending = undefined;
        await vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', false);
      }
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand(commands[0], async token => {
    const record = getRequest(token);
    if (!record || record.editor && record.editor !== vscode.window.activeTextEditor || lastHover?.token !== token) return;
    try {
      if (digest(await readSnapshot(record.snapshotPath)) !== record.snapshotDigest) {
        throw new Error(t('Snapshot replaced. Preview again.'));
      }
      // Focus the existing hover; reopening would anchor it at the text cursor instead.
      await vscode.commands.executeCommand('editor.action.showHover', { focus: 'autoFocusImmediately' });
      lastHover.focused = true;
      return { focused: true, permanentPin: false };
    } catch (error) { vscode.window.showErrorMessage('Zephyr Build Lens: ' + error.message); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand(commands[1], async () => {
    generation += 1;
    pending?.delivery?.deliver(undefined);
    capture?.deliver(undefined);
    capture?.finish(undefined);
    capture = undefined;
    pending = undefined;
    armed = undefined;
    records.clear();
    lastHover = undefined;
    await vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', false);
    await vscode.commands.executeCommand('editor.action.hideHover');
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
    const record = pending || (lastHover && records.get(lastHover.token));
    if (!record) return;
    const source = event.document.uri.fsPath;
    if (samePath(source, record.document.uri.fsPath) || record.snapshot?.inputs?.files?.[source] !== undefined) {
      generation += 1;
      pending?.delivery?.deliver(undefined);
      pending = undefined;
      records.clear(); armed = undefined; lastHover = undefined;
      vscode.commands.executeCommand('setContext', 'devicePreview.inspectPending', false);
      vscode.commands.executeCommand('editor.action.hideHover');
    }
  }));
  return { getRequest, getLastHover: () => lastHover };
}

module.exports = { registerBuildHover, macroNameAt };
