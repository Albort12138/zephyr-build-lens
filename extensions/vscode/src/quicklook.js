// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs');
const { getTranslator } = require('./l10n');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');

// Optional local-macOS adapter implementing the small panel interface used by
// extension.js. JSON-lines stdin/stdout replaces Webview IPC; browser rendering stays
// shared. The default cross-platform Hover never launches this native helper.
function createQuickLookPanel(title, output, launch = spawn, language) {
  const t = getTranslator(language);
  if (process.platform !== 'darwin') {
    throw new Error(t('Quick Look requires macOS. Choose floating or editor presentation on this host.'));
  }
  const executable = path.join(__dirname, '..', 'native', 'Zephyr Build Lens Quick Look.app',
    'Contents', 'MacOS', 'zephyr-build-lens-quicklook');
  if (!fs.existsSync(executable)) {
    throw new Error(t('Native Quick Look helper is missing. Install the macOS Zephyr Build Lens VSIX.'));
  }
  return new Promise((resolve, reject) => {
    const events = new EventEmitter();
    const child = launch(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let disposed = false;
    let ready = false;
    let panelTitle = title;
    let html = '';
    const send = value => {
      if (disposed || !child.stdin.writable) return false;
      child.stdin.write(JSON.stringify(value) + '\n');
      return true;
    };
    // Several exit/error events can race. Make shutdown idempotent so listeners and
    // pending startup state are released once, regardless of which event arrives first.
    const finish = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeout);
      events.emit('dispose');
      lines.close();
      if (!ready) reject(new Error(t('Native Quick Look exited before becoming ready. See Zephyr Build Lens Output.')));
    };
    const subscribe = (event, listener) => {
      events.on(event, listener);
      return { dispose: () => events.off(event, listener) };
    };
    const panel = {
      get title() { return panelTitle; },
      set title(value) { panelTitle = value; },
      get visible() { return !disposed; },
      reveal() { send({ command: 'show' }); },
      dispose() { send({ command: 'close' }); child.stdin.end(); finish(); },
      onDidDispose: listener => subscribe('dispose', listener),
      webview: {
        get html() { return html; },
        set html(value) { html = value; send({ command: 'render', html, title: panelTitle }); },
        onDidReceiveMessage: listener => subscribe('message', listener),
        postMessage: async value => send({ command: 'post', value }),
      },
    };
    const timeout = setTimeout(() => {
      reject(new Error(t('Native Quick Look did not start within 15 seconds. See Zephyr Build Lens Output.')));
      child.kill(); finish();
    }, 15000);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); }
      catch { output.appendLine('Invalid native preview response'); return; }
      if (message.type === 'host-ready' && message.protocol === 1 && !ready) {
        ready = true; clearTimeout(timeout); resolve(panel);
      } else if (message.type === 'webview-message') events.emit('message', message.value);
      else if (message.type === 'host-error') output.appendLine('Quick Look: ' + message.text);
      else if (message.type === 'closed') finish();
    });
    child.stderr.on('data', data => output.appendLine('Quick Look: ' + data.toString().trim()));
    child.stdin.on('error', error => { output.appendLine(error.message); finish(); });
    child.on('error', error => { reject(error); finish(); });
    child.on('exit', (code, signal) => {
      if (code || signal) output.appendLine(`Quick Look exit: ${code ?? signal}`);
      finish();
    });
  });
}

module.exports = { createQuickLookPanel };
