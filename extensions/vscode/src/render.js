// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildTopology } = require('./topology');
const { formatExpansion } = require('./expansion');
const { normalizeLanguage, getTranslator, createTranslator, chinese, evidenceText } = require('./l10n');
// render.js runs in Node, reads the browser script as text, and embeds it in one page.
// panel.js will execute later inside the isolated browser context, without require/fs.
const panelStyle = fs.readFileSync(path.join(__dirname, 'panel.css'), 'utf8');
const panelScript = fs.readFileSync(path.join(__dirname, 'panel.js'), 'utf8');
const escape = value => String(value ?? '').replace(/[&<>"']/g,
  char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
// JSON embedded in HTML needs escaping in addition to JSON serialization: angle
// brackets in source strings must not terminate the surrounding script element.
const json = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

// The bounded viewport gives the DTS tree and details separate scroll owners.
// Their grid/flex children need min-height:0 to shrink instead of growing the page.
// Keep compiler evidence in the details pane so it stays reachable without page scroll.
// Pure HTML generation: no filesystem navigation is granted to the resulting page.
// A random nonce authorizes only the generated inline script/style under CSP. Data,
// translator and topology function are embedded before the browser-side panel code.
function renderPanel(model, nonce) {
  const locale = normalizeLanguage(model.uiLanguage);
  const t = getTranslator(locale);
  const e = (message, ...args) => escape(t(message, ...args));
  const identity = model.identity || {};
  const missing = t('Not recorded');
  const metadata = escape(JSON.stringify({ snapshot_path: model.snapshot_path, snapshot_id: model.snapshot_id,
    ...identity, build: model.build, runtime: model.runtime, precision: model.precision }, null, 2));
  const scheme = ['light', 'highContrastLight'].includes(model.uiTheme) ? 'light' : 'dark';
  const fields = [
    ['Application / sample', identity.application], ['Board', model.build.board],
    ['Build directory', model.build.directory], ['Snapshot file', model.snapshot_path],
    ['Snapshot ID', model.snapshot_id], ['Snapshot created', identity.snapshot_created_at],
    ['Build finished', identity.build_finished_at],
  ];
  return `<!doctype html><html lang="${locale}" data-scheme="${scheme}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${escape(nonce)}'; script-src 'nonce-${escape(nonce)}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zephyr Build Lens</title><style nonce="${escape(nonce)}">${panelStyle}</style></head><body>
<header class="preview-toolbar">
  <span class="brand">Zephyr Build Lens</span><span class="surface-label">${e('Details')}</span>
  <code class="board" title="${escape(model.build.board)}">${escape(model.build.board)}</code>
  <button class="close" data-close-preview title="${e('Close (Escape)')}" aria-label="${e('Close')}">×</button>
</header>
<div class="layout">
  <nav class="topology" aria-label="${e('DTS topology')}">
    <h2>Devicetree</h2>
    <button class="tree-toggle" id="tree-toggle" aria-expanded="false" aria-controls="tree-body">Devicetree</button>
    <div class="tree-body" id="tree-body">
      <div class="scope"><button data-scope="related">${e('Related')}</button><button data-scope="all">${e('All nodes')}</button></div>
      ${model.selection.macro && model.invocations?.length > 1
        ? `<button class="reference overview-link" data-overview>${e('All macro invocations')}</button>` : ''}
      <div id="tree" tabindex="0" role="region" aria-label="${e('DTS topology')}"></div>
    </div>
  </nav>
  <div class="detail-pane" id="detail-pane" tabindex="0" role="region" aria-label="${e('Details')}">
    <header>
      <div id="subject-path" class="breadcrumb"></div>
      <h1 id="subject">${escape(model.selection.macro?.name || model.selected_path)}</h1>
      <p id="evidence-status" class="evidence-status" role="status"></p>
    </header>
    <main id="main"></main>
    <section class="inspection" id="object-detail" tabindex="-1"></section>
    <details class="build-evidence">
      <summary>${e('Build evidence')}</summary>
      <div class="identity-grid" aria-label="${e('Snapshot and build identity')}">
        ${fields.map(([label, value]) => `<span class="label">${e(label)}</span><span>${escape(value || missing)}</span>`).join('')}
      </div>
      <p class="meta">${e('{0} devices', model.devices.length)}${model.comparison?.status === 'unavailable' ? ' · ' + e('No baseline') : ''}</p>
      <p id="node-state" class="meta"></p>
      <p class="selection-status" id="selection-status"></p>
      <div id="warnings">${(model.warnings || []).map(value => `<p class="warning">${escape(evidenceText(value, t))}</p>`).join('')}</div>
      <p class="meta" id="freshness"></p>
      <p class="meta">${e('Data is the ELF initializer, not live RAM. Unchanged fields do not imply unchanged behavior.')}</p>
      <details><summary>${e('Raw build evidence')}</summary><pre>${metadata}</pre></details>
      <details class="compiler-evidence"><summary>${e('Compiler evidence')}</summary><p class="meta">${escape(evidenceText(model.coverage, t))}</p>
        ${(model.expansions || []).map(item => `<h3>${e('Source line {0}', item.source.line)}</h3><pre>${escape(item.declarations.join('\n'))}</pre><details><summary>${e('Full expansion')}</summary><pre>${escape(item.text)}</pre></details>`).join('')}
      </details>
    </details>
  </div>
</div>
<script nonce="${escape(nonce)}">
const M=${json(model)};
const t=(${createTranslator.toString()})(${json(locale)},${json(locale === 'zh-cn' ? chinese : {})});
${buildTopology.toString()}
${formatExpansion.toString()}
${panelScript}
</script></body></html>`;
}

module.exports = { renderPanel, escape };
