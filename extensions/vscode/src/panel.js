// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

/* global acquireVsCodeApi, M, buildTopology, formatExpansion, t */
'use strict';

// This file runs in the Webview browser, not the Node extension host. M, t and
// buildTopology were injected by render.js. acquireVsCodeApi supplies the narrow
// message bridge; the page cannot use Node fs or import the vscode module.
const vscode = acquireVsCodeApi();
const topology = buildTopology(M.all_devices || M.devices, M.devices.map(d => d.id));
const isDts = M.kind === 'dts_node';
let selected = M.focus_path || M.selected_path || M.devices[0]?.node?.path;
let tab = M.focus_path || M.focus_object ? 'device' : isDts ? 'node' : 'macro';
let sourceSelection;
// The selection model stays fixed while browsing one inspector. Within a given
// node and tab, disclosures are emitted in the same compiler / field order.
let readingKey;
const readingPositions = new Map();
const rawCalls = new Set();

function rememberReadingPosition() {
  if (readingKey === undefined) return;
  readingPositions.set(readingKey, {
    top: $('detail-pane').scrollTop,
    open: Array.from(document.querySelectorAll('#main details'), item => item.open),
  });
}

let editorInputsChanged = Boolean(M.editor_inputs_changed);
let freshness = M.freshness || {};
let verificationError = '';
// Reverse lookup for shared config/API/function objects: one symbol can belong to
// several devices. Ownership is derived from saved object edges, not name similarity.
const ownersBySymbol = new Map();
for (const device of (M.all_devices || M.devices)) {
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.kind === 'function' && value.symbol) add(value.symbol);
    Object.values(value).forEach(visit);
  }
  function add(symbol) {
    if (!ownersBySymbol.has(symbol)) ownersBySymbol.set(symbol, new Set());
    ownersBySymbol.get(symbol).add(device);
  }
  for (const symbol of device.objects || []) { add(symbol); visit(M.objects[symbol]?.value); }
}
let unmappedSelection;
let scope = selected && !topology.visible.has(selected) && topology.nodes.has(selected) ? 'all' : 'related';
const expanded = new Set(topology.visible);
for (let node = topology.nodes.get(selected); node; node = topology.nodes.get(node.parent)) expanded.add(node.path);
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// A normal function callback is intentional here: JSON.stringify supplies this as
// the containing object. An arrow callback would capture lexical this and lose kind
// and value_hex, breaking scalar formatting. The JSON is HTML-escaped afterward.
const pretty = value => esc(JSON.stringify(value, function(key, child) {
  return key === 'value' && this.kind === 'scalar' ? (this.value_hex ?? child) : child;
}, 2));

function link(name) {
  return '<button class="reference" data-object="' + esc(name) + '">' + esc(name) + '</button>';
}

function displayPath(path) {
  const normalized = path.replaceAll('\\', '/');
  for (const root of [M.identity?.source?.workspace, M.identity?.application]) {
    if (!root) continue;
    const prefix = root.replaceAll('\\', '/').replace(/\/$/, '') + '/';
    if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
  }
  return path;
}

function sourceLink(source) {
  return '<button class="reference" data-source="' + esc(source.path) + '" data-line="' +
    esc(source.line) + '" title="' + esc(source.path) + '">' + esc(displayPath(source.path)) + ':' + esc(source.line) + '</button>';
}

function stateName(device) {
  if (!device) return t("Structural context");
  if (device.state === 'instantiated') return t("Instantiated");
  if (device.state === 'disabled_in_built_dts') return t("Disabled · not instantiated");
  return t("No device object");
}

function generatedRoles(device) {
  if (!device?.symbol) return [];
  const fields = M.objects[device.symbol]?.value?.fields || {};
  const generated = new Set(isDts ? device.objects : M.generated_objects || []);
  return ['config', 'data', 'device', 'api'].map(role => ({ role,
    symbol: role === 'device' ? device.symbol : fields[role]?.ref,
  })).filter(item => generated.has(item.symbol));
}

function treeNode(node) {
  if (scope === 'related' && !topology.visible.has(node.path)) return '';
  const roles = generatedRoles(node.device);
  const roleBranch = 'objects:' + node.path;
  const objects = roles.length ? '<li><details class="tree-objects" data-branch="' + esc(roleBranch) + '"' +
    (expanded.has(roleBranch) ? ' open' : '') + '><summary>' + esc(t('C objects')) +
    '</summary><ul>' + roles.map(({ role }) => '<li><button data-node-object="' + esc(node.path) +
      '" data-role="' + role + '">' + role + '</button></li>').join('') + '</ul></details></li>' : '';
  const children = node.children.map(treeNode).join('') + objects;
  const labels = node.device?.node?.labels || [];
  const title = labels.length && !labels.includes(node.name) ? labels.join(', ') + ': ' + node.name : node.name;
  const state = stateName(node.device);
  const match = node.related ? (isDts ? t('Selected subtree · ') : t('Macro match · ')) : '';
  const current = selected === node.path;
  const button = '<button class="' + (current ? 'active' : '') + '" aria-current="' + current +
    '" data-node="' + esc(node.path) + '" title="' + esc(node.path + ' · ' + match + state) + '">' + esc(title) +
    (node.device && node.device.state !== 'instantiated' ? '<small class="node-state">' + esc(state) + '</small>' : '') + '</button>';
  const content = children ? '<details data-branch="' + esc(node.path) + '"' +
    (expanded.has(node.path) ? ' open' : '') + '><summary>' + button + '</summary><ul>' +
    children + '</ul></details>' : button;
  return '<li data-path="' + esc(node.path) + '" data-parent="' + esc(node.parent || '') + '">' + content + '</li>';
}

function renderTree() {
  const tree = $('tree');
  const focused = document.activeElement;
  const row = focused && tree.contains(focused) ? focused.closest('button') : null;
  const keys = row ? ['data-node', 'data-node-object', 'data-role', 'data-unmapped'].filter(key => row.hasAttribute(key)) : [];
  tree.innerHTML = topology.root ? '<ul class="dts-tree">' + treeNode(topology.root) + '</ul>' :
    t("<p class=\"empty\">No DTS nodes in this snapshot.</p>");
  if (topology.unmapped.length) {
    $('tree').innerHTML += t("<details><summary>ELF devices without DTS mapping</summary>") +
      topology.unmapped.map(d => '<button data-unmapped="' + esc(d.id) + '">' + esc(d.id) + '</button>').join('') + '</details>';
  }
  if (keys.length) {
    const selector = keys.map(key => '[' + key + '="' + CSS.escape(row.getAttribute(key)) + '"]').join('');
    tree.querySelector(selector)?.focus({ preventScroll: true });
  }
  document.querySelectorAll('[data-scope]').forEach(button => {
    button.classList.toggle('active', button.dataset.scope === scope);
    button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
  });
}

// A field path is built recursively from typed fields, while pointers remain links.
// Displaying the same union bytes through several types does not identify an active arm.
function rows(value, prefix = '') {
  if (!value) return '';
  if (value.kind === 'struct') return Object.entries(value.fields || {}).map(([key, child]) =>
    rows(child, prefix ? prefix + '.' + key : key)).join('');
  const content = value.ref ? link(value.ref) : value.null ? 'NULL' :
    value.kind === 'scalar' ? esc(value.value_hex ?? value.value) + (value.signed_value !== undefined ? '<small class="signed">' + esc(t('signed')) + ' ' + esc(value.signed_value) + '</small>' : '') : value.kind === 'function' ? esc(value.symbol || value.address) :
    value.kind === 'pointer' ? esc(value.address) + ' <small>' + esc(value.unresolved || '') + '</small>' :
    '<details><summary>' + esc(value.kind || 'unresolved') +
    (value.kind === 'union' ? t(" · union views; active member unknown") : '') + '</summary><pre>' + pretty(value) + '</pre></details>';
  const deps = value.ref && M.objects[value.ref]?.dependencies;
  return '<tr><td>' + esc(prefix || '(value)') + '</td><td>' + esc(value.type) + '</td><td>' + content + '</td></tr>' +
    (deps ? '<tr><td colspan="3">' + dependencyDetails(M.objects[value.ref]) + '</td></tr>' : '');
}

// The core owns grouping and handle resolution; render only recorded links.
function dependencyDetails(object) {
  const deps = object?.dependencies;
  if (!deps) return '';
  const labels = { required: 'Direct Dependencies', injected: 'Injected Dependencies', supported: 'Supported' };
  let result = '<section class="deps" aria-label="' + esc(t('Device dependencies')) + '"><h3>' +
    esc(t('Device dependencies')) + '</h3><p class="meta">' + esc(t('Linked handles · not DTS ordinals')) + '</p>';
  if (deps.dynamic) result += '<p class="warning">' + esc(t('Dynamic dependencies · image initializer only')) + '</p>';
  if (deps.status !== 'resolved') result += '<p class="warning">' + esc(t('Dependency groups unresolved')) + '</p>';
  else result += deps.groups.map(group => '<section class="deps-group deps-' + esc(group.kind) + '">' +
    '<h3>' + esc(t(labels[group.kind] || group.kind)) + ' <span class="deps-count">' + group.items.length + '</span></h3>' +
    (group.items.length ? group.items.map(item => {
      const raw = '0x' + item.handle.toString(16).padStart(4, '0');
      const target = item.path ? '<button class="reference" data-deps-node="' + esc(item.path) + '">' + esc(item.path) + '</button>' : item.device ? link(item.device) :
        '<span class="meta">' + esc(t(item.handle === 0 ? 'Reserved slot' : 'Unresolved handle')) + '</span>';
      return '<div class="deps-entry"><code class="deps-handle">[' + item.index + '] ' + item.handle +
        ' <small>' + esc(raw) + '</small></code><div>' + (item.handle === 0 ? '<code>DEVICE_HANDLE_NULL</code> · ' : '') +
        target + (item.path && item.device ? '<br><small>' + link(item.device) + '</small>' : '') + '</div></div>';
    }).join('') : '<p class="meta">' + esc(t('Empty group')) + '</p>') + '</section>').join('');
  result += '<details class="section-fold"><summary>' + esc(t('Handle markers')) +
    '</summary><p class="deps-markers"><code>Z_DEVICE_DEPS_SEP = -32768 (0x8000)</code><br>' +
    '<code>Z_DEVICE_DEPS_ENDS = 32767 (0x7fff)</code></p></details>';
  const generated = deps.generated_source;
  if (generated?.status === 'matched') result += '<details><summary>' + esc(t('Generated array · matches linked ELF')) +
    '</summary>' + sourceLink(generated.source) + '<pre>' + esc(generated.declaration) + '</pre></details>';
  else result += '<p class="warning">' + esc(t(generated?.status === 'mismatch' ?
    'Generated array differs from linked ELF' : 'Generated device_deps.c unavailable')) + '</p>';
  return result + '</section>';
}

function fieldTable(value, field = '') {
  const body = rows(value, field);
  if (!body) return '<p class="empty">' + esc(t('No saved fields for this object.')) + '</p>';
  return '<div class="fields-scroll" tabindex="0" role="region" aria-label="' + esc(t('Saved ELF')) +
    '"><table><thead><tr><th scope="col">' + esc(t('Field')) + '</th><th scope="col">' +
    esc(t('C type')) + '</th><th scope="col">' + esc(t('Saved value')) +
    '</th></tr></thead><tbody>' + body + '</tbody></table></div>';
}

function inspect(object) {
  if (!object) return '<p class="empty">' + esc(t('No resolved object')) + '</p>';
  const facts = [object.value?.type && '<code>' + esc(object.value.type) + '</code>',
    object.address && '<code>' + esc(object.address) + '</code>',
    Number.isFinite(object.size) && esc(t('{0} bytes', object.size)), object.source && sourceLink(object.source)];
  return '<h3 class="symbol-title"><code>' + esc(object.symbol) + '</code></h3><p class="object-facts">' +
    facts.filter(Boolean).join(' · ') + '</p>' + dependencyDetails(object) +
    fieldTable(object.value) + '<details><summary>' + esc(t('Full structure · hexadecimal integers')) +
    '</summary><pre>' + pretty(object) + '</pre></details>';
}

function rangeAttributes(range) {
  return range ? ' data-range-path="' + esc(range.path) + '" data-range-start="' + range.start +
    '" data-range-end="' + range.end + '"' : '';
}

function deviceName(device) {
  return device.node?.labels?.join(', ') || device.node?.path?.split('/').pop() || device.id;
}

function objectRole(name) {
  for (const device of ownersBySymbol.get(name) || []) {
    if (device.symbol === name) return 'device';
    const fields = M.objects[device.symbol]?.value?.fields || {};
    for (const role of ['config', 'data', 'api']) if (fields[role]?.ref === name) return role;
  }
  return 'object';
}

function objectNodes(name) {
  const devices = [...(ownersBySymbol.get(name) || [])];
  return devices.length ? '<div class="node-tags">' + devices.map(device =>
    '<button class="node-tag" data-node="' + esc(device.node?.path || device.id) + '" title="' +
    esc(device.node?.path || device.id) + '">' + esc(deviceName(device)) + '</button>' +
    '<small>' + esc(device.node?.path || device.id) + '</small>').join('') + '</div>' :
    t("<p class=\"meta\">Device ownership unconfirmed</p>");
}

function declarationCard(entry, index) {
  const object = M.objects[entry.symbol];
  const role = entry.kind === 'function' ? 'function' : objectRole(entry.symbol);
  const owners = [...(ownersBySymbol.get(entry.symbol) || [])];
  const title = role === 'device' && owners.length ? owners.map(deviceName).join(', ') : entry.symbol;
  const type = entry.kind === 'function' ? entry.expanded.split('{')[0] : object?.value?.type || 'unresolved';
  return '<section class="declaration-card"' + rangeAttributes(entry.source_range) + '><header>' +
    '<span class="order">' + (index + 1) + '</span><span class="role">' + role + '</span>' +
    '<strong>' + esc(title) + '</strong></header>' +
    '<p class="meta"><code>' + esc(entry.symbol) + '</code><br>' + esc(type) + '</p>' +
    objectNodes(entry.symbol) +
    (entry.kind === 'function' ? t("<p class=\"meta\">Current-source function · ") +
      (entry.function ? t("Linked function reference recorded") : t("Link status unverified")) + '</p><pre class="function-code">' +
      esc(entry.expanded) + '</pre>' + (entry.function?.source ? sourceLink(entry.function.source) : '') :
      '<details' + (['config', 'data'].includes(role) ? ' open' : '') + t("><summary>Fields / full structure</summary>") +
      inspect(object) + '</details>') + '</section>';
}

// Render macro calls and their declaration sequences instead of sorting all objects
// by symbol name. Source ranges attached to verified segments drive later highlighting.
function callTitle(call) {
  return M.selection.macro.name + '(' + Object.values(call.arguments || {}).join(', ') + ')';
}

function expansionMarkup(raw) {
  const formatted = formatExpansion(raw || '');
  if (formatted.length > 65536) return esc(formatted);
  // Highlight complete literals before keywords or numbers. Escaping each piece
  // preserves the formatter's exact text, including spaces inside string literals.
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:static|const|volatile|struct|union|enum|typedef|void|char|short|int|long|unsigned|signed|return|if|else|for|while|sizeof|_Static_assert)\b|\b(?:0[xX][0-9a-fA-F]+|[0-9]+)[uUlL]*\b/g;
  let html = '', end = 0;
  for (const match of formatted.matchAll(tokens)) {
    const token = match[0];
    const kind = /^["']/.test(token) ? 'string' : /^\d/.test(token) ? 'number' : 'keyword';
    html += esc(formatted.slice(end, match.index)) + '<span class="c-' + kind + '">' + esc(token) + '</span>';
    end = match.index + token.length;
  }
  return html + esc(formatted.slice(end));
}

function savedFields(call, device) {
  const context = call.context || {};
  let symbol, value, field = '';
  if (context.kind === 'initializer') {
    symbol = context.object;
    value = context.elf_value;
    field = Array.isArray(context.field) ? context.field.join('.') : context.field || '';
    if (!value) return '<p class="meta"><code>' + esc([symbol, field].filter(Boolean).join('.')) +
      '</code> · ' + esc(t('No confirmed ELF field for this initializer.')) + '</p>';
  } else {
    const generated = call.generated_objects || [];
    // Only pair this call with an object it emitted. For a selected device,
    // prefer its recorded config pointer over other objects in the same macro.
    const fields = M.objects[device?.symbol]?.value?.fields || {};
    const candidates = device
      ? [fields.config?.ref, fields.data?.ref, device.symbol, ...(device.objects || [])]
      : generated;
    symbol = candidates.find(name => generated.includes(name) && M.objects[name]?.value);
    if (!symbol) return '';
    value = M.objects[symbol].value;
  }
  return '<div class="saved-heading"><h2>' + esc(t('Saved ELF')) + '</h2><code>' +
    esc(symbol) + '</code></div>' + fieldTable(value, field);
}

function macroPreview(calls, device) {
  if (!calls.length) return '<p class="empty">' + esc(t('No recorded macro expansion for this selection.')) + '</p>';
  return calls.map(({ call, index }) => {
    let content = '<article class="macro-call" data-invocation="' + esc(call.id ?? index) + '">';
    if (calls.length > 1) content += '<h2><code>' + esc(callTitle(call)) + '</code></h2>';
    content += '<div class="reading-heading"><h2>' + esc(t('Current-source compiler expansion')) +
      '</h2><button class="reference" data-raw-call="' + index +
      '" aria-pressed="' + rawCalls.has(index) + '" aria-controls="expansion-' + index + '">' + esc(t('Full expansion')) +
      '</button></div>' + sourceLink(call.source) + '<pre class="expansion-code" id="expansion-' +
      index + '" tabindex="0">' + (rawCalls.has(index) ? esc(call.expanded) : expansionMarkup(call.expanded)) +
      '</pre>' + savedFields(call, device);
    if (call.declaration_sequence?.length) {
      content += '<details class="declarations"><summary>' + esc(t('Declarations in compiler order')) + '</summary>';
      let order = 0;
      if (call.segments?.length) {
        content += call.segments.map(part => '<section class="macro-segment"' + rangeAttributes(part.source) +
          t("><div class=\"segment-heading\"><span>Source ") + part.source.start + '–' + part.source.end +
          '</span><button class="reference" data-source="' + esc(part.source.path) + '" data-line="' +
          part.source.start + t("\">Go to source</button></div><details class=\"source-fragment\"><summary>Macro source</summary><pre>") +
          esc(part.text) + '</pre></details>' + (part.entries.length ? part.entries.map(entry =>
          declarationCard(entry, order++)).join('') : t("<details><summary>Other output · expressions / assertions / unresolved declarations</summary><pre>") +
          esc(part.expanded) + '</pre></details>') + '</section>').join('');
      } else content += call.declaration_sequence.map(declarationCard).join('');
      content += '</details>';
    } else if (!call.generated_objects?.length && call.context?.kind !== 'initializer') {
      content += '<p class="meta">' + esc(call.context?.kind === 'static_assert' ?
        t('Static assertion; no config/data field initialized here.') :
        t('Expression output; no confirmed static field.')) + '</p>';
    }
    return content + '</article>';
  }).join('');
}

function comparison(device) {
  const c = M.comparison;
  if (!c || c.status === 'unavailable') return '';
  const delta = c.devices?.[device.id];
  if (!delta) return t("<p class=\"meta\">No baseline comparison for this device.</p>");
  return t("<details><summary>Field changes from baseline · ") + (delta.fields?.length || 0) +
    t("</summary><p class=\"meta\">Artifact comparison; does not establish causality for a source line.</p><table><thead><tr><th>Field</th><th>Baseline</th><th>Current</th></tr></thead><tbody>") +
    (delta.fields || []).map(f => '<tr><td>' + esc(f.path) + '</td><td>' +
      (f.before_present ? pretty(f.before_hex ?? f.before) : '(absent)') + '</td><td>' +
      (f.after_present ? pretty(f.after_hex ?? f.after) : '(absent)') + '</td></tr>').join('') + '</tbody></table></details>';
}

function nodeReference(path) {
  return '<button class="reference" data-node="' + esc(path) + '">' + esc(path) + '</button>';
}

function subtreeText(path) {
  function visit(node, depth) {
    const dts = node.device?.node;
    const indent = '  '.repeat(depth);
    const labels = (dts?.labels || []).map(label => label + ': ').join('');
    return indent + labels + node.name + ' {\n' +
      Object.values(dts?.properties || {}).map(prop => prop.split('\n').map(line =>
        indent + '  ' + line).join('\n')).join('\n') + '\n' +
      node.children.map(child => visit(child, depth + 1)).join('\n') + indent + '};\n';
  }
  return topology.nodes.has(path) ? visit(topology.nodes.get(path), 0) : '';
}

function nodeReferences(dts) {
  const refs = [];
  for (const [name, text] of Object.entries(dts.properties || {})) {
    const recorded = dts.property_details?.[name]?.references;
    if (recorded) {
      for (const ref of recorded) refs.push({ property: name, ...ref });
    } else {
      // Canonical saved DTS retains reference tokens. Ignore strings containing '&'.
      const tokens = text.replace(/"(?:\\.|[^"\\])*"/g, '""').matchAll(/&(?:\{([^}]+)\}|([A-Za-z_][A-Za-z_0-9]*))/g);
      for (const token of tokens) {
        const candidates = [...topology.nodes.values()].filter(node => token[1] ?
          node.path === token[1] : node.device?.node?.labels?.includes(token[2]));
        if (candidates.length === 1) refs.push({ property: name, token: token[0], path: candidates[0].path });
      }
    }
  }
  return refs;
}

function dtsDetails(node) {
  const dts = node.device?.node;
  if (!dts) return '<p class="empty">' + esc(t('No properties recorded for this ancestor.')) + '</p>';
  const properties = Object.entries(dts.properties || {});
  const references = nodeReferences(dts);
  const sources = dts.sources || [];
  const facts = [dts.status && 'status = <code>' + esc(dts.status) + '</code>', esc(stateName(node.device))];
  if (dts.compatible?.length) facts.push('<code>' + dts.compatible.map(esc).join(', ') + '</code>');
  let content = '<p class="node-facts">' + facts.filter(Boolean).join(' · ') + '</p><h2>' + esc(t('Final properties')) + '</h2>';
  if (properties.length) {
    content += '<div class="property-scroll" tabindex="0" role="region" aria-label="' + esc(t('Final properties')) +
      '"><table><thead><tr><th scope="col">' + esc(t('Property')) + '</th><th scope="col">' + esc(t('Final value')) +
      '</th><th scope="col">' + esc(t('Final assignment')) + '</th></tr></thead><tbody>';
    for (const [name, declaration] of properties) {
      const source = dts.property_details?.[name]?.source;
      // dtlib stores the complete DTS declaration. Keep unfamiliar spellings
      // verbatim and show the full saved subtree below the value table.
      const prefix = name + ' = ';
      const value = declaration === name + ';' ? t('Present') :
        declaration.startsWith(prefix) && declaration.endsWith(';') ? declaration.slice(prefix.length, -1) : declaration;
      content += '<tr' + rangeAttributes(source && { path: source.path, start: source.line, end: source.line }) +
        '><td><code>' + esc(name) + '</code></td><td><code class="property-value">' + esc(value) + '</code></td><td>' +
        (source ? sourceLink(source) : '<span class="meta">' + esc(t('Not recorded')) + '</span>') + '</td></tr>';
    }
    content += '</tbody></table></div>';
  } else content += '<p class="empty">' + esc(t('No properties recorded for this node.')) + '</p>';
  if (references.length) content += '<h3>' + esc(t('Node references')) + '</h3><ul class="reference-list">' +
    references.map(ref => '<li><code>' + esc(ref.property) + ' · ' + esc(ref.token) + '</code>' + nodeReference(ref.path) + '</li>').join('') + '</ul>';
  content += '<details class="section-fold"' + (properties.length ? '' : ' open') + '><summary>' +
    esc(t('Merged DTS subtree')) + '</summary><pre tabindex="0">' + esc(subtreeText(node.path)) + '</pre></details>';
  if (sources.length) content += '<details class="section-fold"><summary>' + esc(t('Recorded source locations')) +
    '</summary><ul class="source-list">' + sources.map(source => '<li>' + sourceLink(source) + '</li>').join('') + '</ul></details>';
  return content;
}

// A DTS subtree and its instantiated C objects are joined for navigation, but remain
// distinct evidence. A DTS node may legitimately have no linked device in this build.
function compiledStructure(node) {
  const path = node.path;
  const devices = (M.all_devices || M.devices).filter(device => device.node &&
    (device.node.path === path || device.node.path.startsWith(path === '/' ? '/' : path + '/')));
  let content = '<h2 class="section-title">' + esc(t('C objects for this node & children')) + '</h2>';
  if (!devices.length) return content + '<p class="empty">' + esc(t('No linked objects in this subtree.')) + '</p>';
  for (const device of devices) {
    const current = device.node.path === path;
    content += '<details class="device-group"' + (current ? ' open' : '') + '><summary><code>' + esc(device.node.path) +
      '</code> <span class="meta">' + esc(stateName(device)) + '</span></summary>';
    if (device.symbol) {
      const root = M.objects[device.symbol];
      const fields = root?.value?.fields || {};
      for (const role of roles) {
        const pointer = fields[role];
        const object = role === 'device' ? root : M.objects[pointer?.ref];
        const label = object?.symbol || (pointer?.null ? 'NULL' : t('Unresolved'));
        content += '<details class="role-row"><summary><code>' + role + '</code> <span>' + esc(label) +
          '</span></summary>' + (object ? inspect(object) : '<p class="empty">' + esc(pointer?.null ? 'NULL' : t('No resolved object')) + '</p>') + '</details>';
      }
      const other = (device.objects || []).filter(name => name !== device.symbol &&
        !['config', 'data', 'api'].some(role => fields[role]?.ref === name));
      if (other.length) content += '<details class="role-row"><summary>' + esc(t('Other references')) + '</summary><ul class="source-list">' +
        other.map(name => '<li>' + link(name) + '</li>').join('') + '</ul></details>';
    } else content += '<p class="empty">' + esc(t('No linked device object in this ELF.')) + '</p>';
    content += '</details>';
  }
  return content;
}

const roles = ['config', 'data', 'device', 'api'];

function viewButton(id, label, active) {
  return '<button data-tab="' + id + '" aria-pressed="' + active + '" class="' +
    (active ? 'active' : '') + '">' + esc(label) + '</button>';
}

function renderDetail() {
  const unmapped = topology.unmapped.find(device => device.id === unmappedSelection);
  const node = unmapped ? undefined : topology.nodes.get(selected);
  const device = unmapped || node?.device;
  const instantiated = device?.state === 'instantiated';
  const calls = (M.invocations || []).map((call, index) => ({ call, index })).filter(({ call }) =>
    device ? (call.devices || []).includes(device.id) : !node);
  const primary = [];
  if (!isDts) primary.push(['macro', t('Macro expansion')]);
  if (isDts && node) primary.push(['node', t('Node overview')]);
  if (node) primary.push(['dts', 'DTS']);
  if (node || device) primary.push(['compiled', t('C objects')]);
  const roleTab = instantiated && roles.includes(tab);
  if (!roleTab && !primary.some(([id]) => id === tab)) tab = primary[0]?.[0];
  const nextKey = JSON.stringify([node?.path || device?.id, tab]);
  if (nextKey === readingKey) return;
  rememberReadingPosition();
  readingKey = nextKey;
  const objectsActive = tab === 'compiled' || roleTab;
  const path = node?.path || device?.id || M.selected_path;
  $('subject-path').textContent = path || displayPath(M.selection.file || '');
  $('subject').textContent = tab === 'macro'
    ? (calls.length === 1 ? callTitle(calls[0].call) : M.selection.macro?.name)
    : node?.device?.node?.labels?.join(', ') || node?.name || device?.symbol || path;
  $('node-state').textContent = node || device ? stateName(device) : '';
  const tabs = primary.map(([id, label]) => viewButton(id, label,
    id === 'compiled' ? objectsActive : tab === id)).join('');
  let content = tabs ? '<div class="tabs">' + tabs + '</div>' : '';
  if (objectsActive && instantiated) {
    content += '<div class="object-tabs">' + viewButton('compiled', t('Overview'), tab === 'compiled') +
      roles.map(role => viewButton(role, role, tab === role)).join('') + '</div>';
  }
  const root = M.objects?.[device?.symbol];
  const fields = root?.value?.fields || {};
  if (tab === 'macro') content += macroPreview(calls, device);
  else if (tab === 'node') content += dtsDetails(node) + compiledStructure(node);
  else if (tab === 'dts') content += dtsDetails(node);
  else if (tab === 'compiled') content += node ? compiledStructure(node) : inspect(root);
  else if (tab === 'device') content += inspect(root);
  else if (roleTab) content += fields[tab]?.null ? '<p class="empty">' + esc(tab) +
    t(" = NULL (saved null reference)</p>") : inspect(M.objects[fields[tab]?.ref]);
  else content += '<p class="empty">' + esc(t('Node absent from saved build DTS. Check the selected build and snapshot.')) + '</p>';
  if (device && !instantiated && tab === 'macro') content += '<p class="meta">' + esc(t('No linked device object in this ELF.')) + '</p>';
  if (device) content += comparison(device);
  $('main').innerHTML = content;
  $('object-detail').innerHTML = '';
  const saved = readingPositions.get(readingKey);
  if (saved) document.querySelectorAll('#main details').forEach((item, i) => { item.open = saved.open[i]; });
  $('detail-pane').scrollTop = saved?.top || 0;
  if (sourceSelection) focusSource(sourceSelection, false);
}

// Highlight only recorded ranges for the same source path and unchanged document.
// The validity bit comes from the extension-host content hash. A line overlap is a
// navigation aid inside confirmed segments, not proof that the patch changed a field.
function focusSource(selection, scroll = true) {
  sourceSelection = selection;
  const elements = [...document.querySelectorAll('[data-range-path]')];
  const matched = [];
  for (const element of elements) {
    const hit = selection.valid !== false && element.dataset.rangePath === selection.path &&
      Number(element.dataset.rangeStart) <= selection.end && selection.start <= Number(element.dataset.rangeEnd);
    element.classList.toggle('source-focus', hit);
    if (hit) matched.push(element);
  }
  const label = selection.valid === false ? t("Source changed. Refresh to restore selection mapping.") :
    matched.length ? t("Source lines ") + selection.start + '–' + selection.end + t(" · confirmed fragments/declarations") :
    t("No confirmed match for this selection. Try the macro or node overview.");
  if ($('selection-status')) $('selection-status').textContent = label;
  if (scroll && matched.length) {
    const target = matched[0];
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS') parent.open = true;
    }
    target.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
  }
  return matched.length;
}

document.addEventListener('toggle', event => {
  const branch = event.target.dataset?.branch;
  if (branch) event.target.open ? expanded.add(branch) : expanded.delete(branch);
}, true);

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented) {
    event.preventDefault();
    vscode.postMessage({ type: 'close-preview' });
  }
});
// Event delegation uses one listener for buttons inserted by later render calls.
// Inspect a data-* attribute, update local view state, or send a small message to Node.
// Only the extension host can validate a requested source path and open an editor.
document.addEventListener('click', event => {
  if (event.target.closest('[data-close-preview]')) {
    vscode.postMessage({ type: 'close-preview' });
    return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  if (button.id === 'tree-toggle') {
    button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
  } else if (button.dataset.rawCall !== undefined) {
    const call = M.invocations[Number(button.dataset.rawCall)];
    const code = $(button.getAttribute('aria-controls'));
    const raw = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(raw));
    if (raw) {
      rawCalls.add(Number(button.dataset.rawCall));
      code.textContent = call.expanded;
    } else {
      rawCalls.delete(Number(button.dataset.rawCall));
      code.innerHTML = expansionMarkup(call.expanded);
    }
  } else if (button.dataset.overview !== undefined) {
    selected = undefined; unmappedSelection = undefined; tab = 'macro'; renderTree(); renderDetail();
  } else if (button.dataset.nodeObject) {
    selected = button.dataset.nodeObject; tab = button.dataset.role; unmappedSelection = undefined;
    renderTree(); renderDetail();
  } else if (button.dataset.node || button.dataset.depsNode) {
    selected = button.dataset.depsNode || button.dataset.node; unmappedSelection = undefined;
    if (button.dataset.depsNode) tab = 'dts';
    if (!topology.visible.has(selected)) scope = 'all';
    for (let node = topology.nodes.get(selected); node; node = topology.nodes.get(node.parent)) expanded.add(node.path);
    renderTree(); renderDetail();
  } else if (button.dataset.scope) {
    scope = button.dataset.scope; unmappedSelection = undefined;
    if (scope === 'related' && !topology.visible.has(selected)) selected = M.devices[0]?.node?.path || topology.root?.path;
    renderTree(); renderDetail();
  } else if (button.dataset.tab) {
    const nextTab = button.dataset.tab;
    tab = nextTab;
    renderDetail();
    // The selected button was recreated. Keep keyboard navigation in the same group.
    const group = button.parentElement?.className;
    if (group === 'tabs' || group === 'object-tabs') {
      document.querySelector('.' + group + ' [data-tab="' + nextTab + '"]')?.focus({ preventScroll: true });
    }
  } else if (button.dataset.unmapped) {
    selected = undefined; unmappedSelection = button.dataset.unmapped; tab = 'device'; renderDetail();
  } else if (button.dataset.object) {
    const object = M.objects[button.dataset.object];
    if (object) {
      $('object-detail').innerHTML = inspect(object);
      $('object-detail').focus?.({ preventScroll: true });
      $('object-detail').scrollIntoView?.({ block: 'start', behavior: 'auto' });
    }
  } else if (button.dataset.source) {
    vscode.postMessage({ type: 'source', path: button.dataset.source, line: Number(button.dataset.line) });
  }
});

// Host -> browser updates arrive on this bridge. Source-selection messages must
// match this model's snapshot ID; an event for an older panel must not highlight it.
function renderFreshness() {
  const notes = [];
  if (editorInputsChanged) notes.push(t("Source edited. Preview needs verification; no automatic build."));
  if (freshness.status === 'stale') {
    notes.push(t("Snapshot stale: source, scope or artifacts changed. Refresh after a successful build."));
  } else if (!editorInputsChanged && freshness.status === 'unchanged_since_extraction') {
    notes.push(t("Recorded inputs unchanged since extraction; source correspondence is recorded separately."));
  }
  // Disk identity, editor buffers and build completion are independent evidence.
  // A successful disk check cannot clear an unsaved edit or prove a later build succeeded.
  if (freshness.latest_build_attempt) notes.push(t(freshness.latest_build_attempt));
  else if (freshness.build_graph_state && freshness.build_graph_state !== 'elf_target_completed') {
    notes.push(t("Latest build has not published a snapshot; it may be running or failed. Showing the previous result."));
  }
  const correspondence = freshness.build_source_correspondence || M.build.source_correspondence;
  const recorded = ['recorded_success_observed_inputs_match', 'recorded_build_graph_observed_inputs_match'].includes(correspondence);
  const status = [];
  if (editorInputsChanged) status.push(t('Source edited'));
  if (freshness.status === 'stale') status.push(t('Stale snapshot'));
  if (verificationError) status.push(verificationError);
  if (freshness.latest_build_attempt || (freshness.build_graph_state && freshness.build_graph_state !== 'elf_target_completed')) {
    status.push(t('Showing the previous build'));
  }
  if (!recorded) status.push(t('Source and build correspondence unverified'));
  const summary = $('evidence-status');
  const value = status.join(' · ') || t('Saved ELF');
  if (summary.textContent !== value) summary.textContent = value;
  summary.className = 'evidence-status' + (status.length ? ' attention' : '');
  $('freshness').textContent = [...notes, verificationError].filter(Boolean).join(' ');
}
window.addEventListener('message', event => {
  const value = event.data;
  if (value.type === 'source-selection' && value.snapshot_id === M.snapshot_id) {
    focusSource(value);
    vscode.postMessage({ type: 'selection-highlighted', path: value.path, start: value.start,
      end: value.end, valid: value.valid, count: document.querySelectorAll('.source-focus').length });
  }
  if (value.type === 'freshness') {
    freshness = value.status;
    verificationError = '';
    // Only the host can recheck live buffers. Legacy/disk-only messages keep the warning.
    if (typeof value.editor_inputs_changed === 'boolean') editorInputsChanged = value.editor_inputs_changed;
    renderFreshness();
  }
  if (value.type === 'dirty-source') {
    editorInputsChanged = value.dirty !== false;
    renderFreshness();
  }
  if (value.type === 'status-error') {
    verificationError = value.text;
    renderFreshness();
  }
});

renderTree(); renderDetail();
if (M.focus_object && M.objects[M.focus_object] && $('object-detail')) {
  $('object-detail').innerHTML = inspect(M.objects[M.focus_object]);
}
renderFreshness();
if (M.selection.start) focusSource({ path: M.selection.file, start: M.selection.start, end: M.selection.end }, false);
vscode.postMessage({ type: 'ready', tree: [...document.querySelectorAll('li[data-path]')].map(item =>
  ({ path: item.dataset.path, parent: item.dataset.parent })),
  outputObjects: [...document.querySelectorAll('[data-node-object]')].map(item =>
    ({ node: item.dataset.nodeObject, role: item.dataset.role })),
  content: $('main').textContent, activeTab: tab });
