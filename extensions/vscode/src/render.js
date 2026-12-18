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
  const light = model.uiTheme === 'light' || model.uiTheme === 'highContrastLight';
  const colors = light ? ['#1f2328', '#ffffff', '#6b7280', '#d0d7de', '#f6f8fa', '#0969da']
    : ['#d4d4d4', '#1e1e1e', '#a0a0a0', '#3c3c3c', '#252526', '#4daafc'];
  return `<!doctype html><html lang="${locale}"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${escape(nonce)}'; script-src 'nonce-${escape(nonce)}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zephyr Build Lens</title><style nonce="${escape(nonce)}">
:root{--lens-text:${colors[0]};--lens-bg:${colors[1]};--lens-muted:${colors[2]};--lens-line:${colors[3]};--lens-code:${colors[4]};--lens-accent:${colors[5]}}
html{height:100%;overflow:hidden}*{box-sizing:border-box}body{height:100vh;display:flex;flex-direction:column;overflow:hidden;margin:0;padding:16px 20px;font:13px/1.55 var(--vscode-font-family,system-ui);color:var(--vscode-foreground,var(--lens-text));background:var(--vscode-editor-background,var(--lens-bg))}
h1,h2,h3,p{margin:0 0 10px}h1{font:500 17px var(--vscode-editor-font-family,ui-monospace,monospace);overflow-wrap:anywhere}h2{font-size:14px;font-weight:600;overflow-wrap:anywhere}h3{font-size:12px;font-weight:600;overflow-wrap:anywhere}
.preview-toolbar{flex-shrink:0;display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:16px}.brand{font-size:12px;font-weight:600}.meta{font-size:12px;color:var(--vscode-descriptionForeground,var(--lens-muted));overflow-wrap:anywhere}.context-line{display:flex;flex-wrap:wrap;gap:6px 16px}.context-line span+span:before{content:'·';margin-right:16px;color:var(--lens-muted)}
button{font:inherit;cursor:pointer;color:inherit;border:0;background:transparent;padding:5px 8px;border-radius:3px}button:hover{background:var(--vscode-list-hoverBackground,var(--lens-code))}button:focus-visible,summary:focus-visible{outline:1px solid var(--vscode-focusBorder,var(--lens-accent));outline-offset:2px}.reference{padding:0;text-align:left;color:var(--vscode-textLink-foreground,var(--lens-accent));overflow-wrap:anywhere}.reference:hover{text-decoration:underline}
code,pre{font:12px/1.65 var(--vscode-editor-font-family,ui-monospace,monospace)}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:520px;overflow:auto;padding:10px 12px;background:var(--vscode-textCodeBlock-background,var(--lens-code));margin:8px 0}
.build-summary,.evidence-details{border-top:1px solid var(--vscode-panel-border,var(--lens-line));padding-top:10px;margin:12px 0}.build-summary summary,.evidence-details summary{font-size:12px}.identity-grid{display:grid;grid-template-columns:110px minmax(0,1fr);gap:6px 14px;margin-top:12px;overflow-wrap:anywhere;font-size:12px}.identity-grid .label{color:var(--vscode-descriptionForeground,var(--lens-muted))}
details{margin:10px 0}summary{cursor:pointer}.warning{border-left:2px solid var(--vscode-editorWarning-foreground,#bf8803);padding:4px 10px;margin:8px 0;font-size:12px}
.preview-context{flex:0 1 auto;min-height:0;max-height:40%;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.layout{flex:1;min-height:0;display:grid;grid-template-rows:minmax(0,1fr);grid-template-columns:minmax(180px,28%) minmax(0,1fr);gap:20px;margin-top:18px;border-top:1px solid var(--vscode-panel-border,var(--lens-line));padding-top:16px}.topology{display:flex;flex-direction:column;min-height:0;overflow:hidden;border-right:1px solid var(--vscode-panel-border,var(--lens-line));padding-right:14px;min-width:0}.scope,.tabs{display:flex;gap:4px;flex-wrap:wrap;margin:8px 0 14px}.scope button,.tabs button{font-size:12px;color:var(--vscode-descriptionForeground,var(--lens-muted));border-radius:0;border-bottom:2px solid transparent}.scope button.active,.tabs button.active{color:var(--vscode-foreground,var(--lens-text));border-bottom-color:var(--vscode-focusBorder,var(--lens-accent))}
.topology>h2,.topology>.scope{flex-shrink:0}
#tree,.detail-pane{min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding-right:4px}#tree{flex:1}.detail-pane{min-width:0}
#tree,.detail-pane,.preview-context{scrollbar-width:thin;scrollbar-color:var(--vscode-scrollbarSlider-background,#646464) transparent}#tree:focus-visible,.detail-pane:focus-visible{outline:1px solid var(--vscode-focusBorder,var(--lens-accent));outline-offset:-1px}
.dts-tree,.dts-tree ul{list-style:none;padding-left:14px;margin:0}.dts-tree{padding:0}.dts-tree li{margin:3px 0}.dts-tree details{margin:0}.dts-tree summary{display:list-item}.dts-tree button{padding:3px 4px;text-align:left;max-width:100%;overflow-wrap:anywhere}.dts-tree button.active{background:var(--vscode-list-activeSelectionBackground,var(--lens-code));color:var(--vscode-list-activeSelectionForeground,inherit)}.badge{font-size:10px;color:var(--vscode-descriptionForeground,var(--lens-muted));margin-left:6px}.disabled{opacity:.65}
table{width:100%;border-collapse:collapse;table-layout:fixed;font:12px/1.5 var(--vscode-editor-font-family,ui-monospace,monospace)}th,td{text-align:left;vertical-align:top;padding:7px 8px;border-bottom:1px solid var(--vscode-panel-border,var(--lens-line));overflow-wrap:anywhere}th{font-weight:500;color:var(--vscode-descriptionForeground,var(--lens-muted))}th:first-child{width:32%}th:nth-child(2){width:25%}.signed{display:block;font-size:10px;color:var(--vscode-descriptionForeground,var(--lens-muted))}
.deps{margin:8px 0 14px}.deps-group{--dep:var(--lens-accent);border-left:3px solid var(--dep);padding:8px 12px;margin:10px 0;background:color-mix(in srgb,var(--dep) 7%,transparent)}.deps-required{--dep:var(--vscode-charts-blue,#3794ff)}.deps-injected{--dep:var(--vscode-charts-orange,#d18616)}.deps-supported{--dep:var(--vscode-charts-green,#388a34)}.deps-group h3{color:var(--dep);margin-bottom:6px}.deps-count{font:11px var(--vscode-editor-font-family,monospace);margin-left:6px}.deps-entry{display:grid;grid-template-columns:110px minmax(0,1fr);gap:12px;padding:5px 0;align-items:baseline}.deps-handle{color:var(--dep);white-space:nowrap}.deps-handle small{display:block;color:var(--vscode-descriptionForeground,var(--lens-muted))}.deps-markers{font-size:10px;color:var(--vscode-descriptionForeground,var(--lens-muted));margin-top:10px}.deps-group p{margin:0}.deps-entry .reference{text-align:left}
.macro-call{margin:12px 0 20px}.macro-call+.macro-call{border-top:1px solid var(--vscode-panel-border,var(--lens-line));padding-top:16px}.macro-segment{margin:14px 0;padding-left:12px;border-left:1px solid var(--vscode-panel-border,var(--lens-line))}.segment-heading{display:flex;justify-content:space-between;gap:12px;font-size:11px;color:var(--vscode-descriptionForeground,var(--lens-muted))}.declaration-card{padding:10px 0;margin:4px 0}.declaration-card header{display:flex;align-items:baseline;gap:8px;overflow-wrap:anywhere}.order{font:11px var(--vscode-editor-font-family,monospace);color:var(--vscode-descriptionForeground,var(--lens-muted))}.role{font:11px var(--vscode-editor-font-family,monospace);color:var(--vscode-textLink-foreground,var(--lens-accent))}.node-tags{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 8px;margin:6px 0;align-items:center;overflow-wrap:anywhere}.node-tag{font:11px var(--vscode-editor-font-family,monospace);color:var(--vscode-textLink-foreground,var(--lens-accent));padding:0;text-align:left}.node-tags small{font:10px var(--vscode-editor-font-family,monospace);color:var(--vscode-descriptionForeground,var(--lens-muted))}
.selection-status{font-size:11px;color:var(--vscode-descriptionForeground,var(--lens-muted));margin-bottom:12px}.source-focus{outline:1px solid var(--vscode-focusBorder,var(--lens-accent));background:var(--vscode-editor-findMatchHighlightBackground,var(--lens-code));animation:source-pulse .5s ease-out}.inspection{border-top:1px solid var(--vscode-panel-border,var(--lens-line));margin-top:18px;padding-top:12px}.empty{padding:12px 0;color:var(--vscode-descriptionForeground,var(--lens-muted))}
button,summary{transition:background-color .12s ease,color .12s ease}details[open]>summary{margin-bottom:8px}@keyframes source-pulse{from{opacity:.65}to{opacity:1}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}@media(max-width:600px){body{padding:12px}.layout{grid-template-columns:1fr;grid-template-rows:minmax(0,38%) minmax(0,1fr);gap:12px}.topology{border-right:0;border-bottom:1px solid var(--vscode-panel-border,var(--lens-line));padding-right:0;padding-bottom:8px}}
</style></head><body>
<header class="preview-toolbar"><span class="brand">Zephyr Build Lens</span><button data-close-preview title="${e('Close (Escape)')}">${e('Close')} ×</button></header>
<div class="preview-context"><h1>${escape(model.selection.macro?.name || model.selected_path)}</h1>
<p class="context-line meta"><span>${escape(model.build.board)}</span><span>${e('{0} devices', model.devices.length)}</span><span>${escape(identity.snapshot_created_at || missing)}</span></p>
<section class="build-summary" aria-label="${e('Snapshot and build identity')}"><details><summary>${e('Build')} · ${escape(path.basename(identity.application || model.snapshot_path || missing))} · ${escape(String(model.snapshot_id || '').slice(0, 12))}</summary><div class="identity-grid">
${[['Application / sample', identity.application], ['Board', model.build.board], ['Build directory', model.build.directory], ['Snapshot file', model.snapshot_path], ['Snapshot created', identity.snapshot_created_at], ['Build finished', identity.build_finished_at]].map(([label, value]) => `<span class="label">${e(label)}</span><span>${escape(value || missing)}</span>`).join('')}
</div><details><summary>${e('Raw build evidence')}</summary><pre>${metadata}</pre></details></details></section>
<details class="evidence-details"><summary>${e('Evidence')} · ${model.freshness.status === 'stale' ? e('Stale snapshot') : e('Saved ELF')} · ${!['recorded_success_observed_inputs_match', 'recorded_build_graph_observed_inputs_match'].includes(model.build.source_correspondence) ? e('Source unverified') + ' · ' : ''}${model.comparison?.status === 'unavailable' ? e('No baseline') + ' · ' : ''}${e('{0} notes', model.warnings.length)}</summary>
<div id="warnings">${model.warnings.map(value => `<div class="warning">${escape(evidenceText(value, t))}</div>`).join('')}</div>
<p class="meta" id="freshness">${model.freshness.status === 'stale' ? e('Snapshot is stale. Saved values are shown.') : e('Recorded inputs unchanged since extraction; source correspondence is recorded separately.')}</p>
<p class="meta">${e('Data is the ELF initializer, not live RAM. Unchanged fields do not imply unchanged behavior.')}</p>
</details></div>
<div class="layout"><nav class="topology" aria-label="${e('DTS topology')}"><h2>Devicetree</h2>
<div class="scope"><button data-scope="related" class="active">${e('Related')}</button><button data-scope="all">${e('All nodes')}</button></div>
<div id="tree" tabindex="0" role="region" aria-label="${e('DTS topology')}"></div></nav><div class="detail-pane" id="detail-pane" tabindex="0" role="region" aria-label="${e('Details')}"><div class="selection-status" id="selection-status">${e('Select source to locate confirmed declarations.')}</div><main id="main"></main>
<details class="compiler-evidence"><summary>${e('Compiler evidence')}</summary><p class="meta">${escape(evidenceText(model.coverage, t))}</p>
${(model.expansions || []).map(item => `<h3>${e('Source line {0}', item.source.line)}</h3><pre>${escape(item.declarations.join('\n'))}</pre><details><summary>${e('Full expansion')}</summary><pre>${escape(item.text)}</pre></details>`).join('')}</details></div></div>
<script nonce="${escape(nonce)}">
const M=${json(model)};
const t=(${createTranslator.toString()})(${json(locale)},${json(locale === 'zh-cn' ? chinese : {})});
${buildTopology.toString()}
${formatExpansion.toString()}
${panelScript}
</script></body></html>`;
}

module.exports = { renderPanel, escape };
