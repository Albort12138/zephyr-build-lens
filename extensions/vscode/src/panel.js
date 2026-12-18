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
let editorInputsChanged = Boolean(M.editor_inputs_changed);
let freshness = M.freshness;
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
let scope = 'related';
const expanded = new Set(topology.visible);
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

function sourceLink(source) {
  return '<button class="reference" data-source="' + esc(source.path) + '" data-line="' +
    source.line + '">' + esc(source.path) + ':' + source.line + '</button>';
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
  const objects = generatedRoles(node.device).map(item => '<li><button data-node-object="' +
    esc(node.path) + '" data-role="' + item.role + '">' + item.role +
    t("<span class=\"badge\">C object</span></button></li>")).join('');
  const children = objects + node.children.map(treeNode).join('');
  const labels = node.device?.node?.labels || [];
  const title = labels.length && !labels.includes(node.name) ? labels.join(', ') + ': ' + node.name : node.name;
  const css = [selected === node.path ? 'active' : '', node.related ? 'related' : '',
    node.device?.state === 'disabled_in_built_dts' ? 'disabled' : ''].join(' ');
  const button = '<button class="' + css + '" data-node="' + esc(node.path) + '">' + esc(title) +
    '<span class="badge">' + (node.related ? (isDts ? t("Selected subtree · ") : t("Macro match · ")) : '') + stateName(node.device) + '</span></button>';
  const content = children ? '<details data-branch="' + esc(node.path) + '"' +
    (expanded.has(node.path) ? ' open' : '') + '><summary>' + button + '</summary><ul>' +
    children + '</ul></details>' : button;
  return '<li data-path="' + esc(node.path) + '" data-parent="' + esc(node.parent || '') + '">' + content + '</li>';
}

function renderTree() {
  $('tree').innerHTML = topology.root ? '<ul class="dts-tree">' + treeNode(topology.root) + '</ul>' :
    t("<p class=\"empty\">No DTS nodes in this snapshot.</p>");
  if (topology.unmapped.length) {
    $('tree').innerHTML += t("<details><summary>ELF devices without DTS mapping</summary>") +
      topology.unmapped.map(d => '<button data-unmapped="' + esc(d.id) + '">' + esc(d.id) + '</button>').join('') + '</details>';
  }
  document.querySelectorAll('[data-scope]').forEach(button => {
    button.classList.toggle('active', button.dataset.scope === scope);
  });
}

// A field path is built recursively from typed fields, while pointers remain links.
// Displaying the same union bytes through several types does not identify an active arm.
function rows(value, prefix = '') {
  if (!value) return '';
  if (value.kind === 'struct') return Object.entries(value.fields || {}).map(([key, child]) =>
    rows(child, prefix ? prefix + '.' + key : key)).join('');
  const content = value.ref ? link(value.ref) : value.null ? 'NULL' :
    value.kind === 'scalar' ? esc(value.value_hex ?? value.value) + (value.signed_value !== undefined ? '<small class="signed">signed ' + esc(value.signed_value) + '</small>' : '') : value.kind === 'function' ? esc(value.symbol || value.address) :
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
  result += '<p class="deps-markers"><code>Z_DEVICE_DEPS_SEP = -32768 (0x8000)</code> · ' +
    '<code>Z_DEVICE_DEPS_ENDS = 32767 (0x7fff)</code></p>';
  const generated = deps.generated_source;
  if (generated?.status === 'matched') result += '<details><summary>' + esc(t('Generated array · matches linked ELF')) +
    '</summary>' + sourceLink(generated.source) + '<pre>' + esc(generated.declaration) + '</pre></details>';
  else result += '<p class="warning">' + esc(t(generated?.status === 'mismatch' ?
    'Generated array differs from linked ELF' : 'Generated device_deps.c unavailable')) + '</p>';
  return result + '</section>';
}

function inspect(object) {
  if (!object) return t("<p>Object unresolved.</p>");
  return '<h3>' + esc(object.symbol) + ' · ' + esc(object.value?.type || 'unresolved') + '</h3>' +
    (object.source ? sourceLink(object.source) : '') + t("<p class=\"meta\">Address ") + esc(object.address) +
    ' · ' + object.size + t(" bytes</p>") + dependencyDetails(object) +
    t("<table><thead><tr><th>Field</th><th>Type</th><th>Value / reference</th></tr></thead><tbody>") +
    rows(object.value) + t("</tbody></table><details><summary>Full structure · hexadecimal integers</summary><pre>") + pretty(object) + '</pre></details>';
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
function macroPreview(device) {
  const calls = (M.invocations || []).filter(call => !device || call.devices.includes(device.id));
  if (!calls.length) return t("<p class=\"empty\">Structural DTS context; no output evidence for this macro.</p>");
  return calls.map(call => {
    const heading = M.selection.macro.name + '(' + Object.values(call.arguments).join(', ') + ')';
    let content = '<article class="macro-call" data-invocation="' + call.id + '"><h3>' + esc(heading) + '</h3>' + sourceLink(call.source);
    if (call.declaration_sequence?.length) {
      content += t("<p class=\"meta\">Compiler emission order · selection mapping at fragment/declaration level.</p>");
      let index = 0;
      if (call.segments?.length) {
        content += call.segments.map(part => '<section class="macro-segment"' + rangeAttributes(part.source) +
          t("><div class=\"segment-heading\"><span>Source ") + part.source.start + '–' + part.source.end +
          '</span><button class="reference" data-source="' + esc(part.source.path) + '" data-line="' +
          part.source.start + t("\">Go to source</button></div><details class=\"source-fragment\"><summary>Macro source</summary><pre>") +
          esc(part.text) + '</pre></details>' + (part.entries.length ? part.entries.map(entry =>
          declarationCard(entry, index++)).join('') : t("<details><summary>Other output · expressions / assertions / unresolved declarations</summary><pre>") +
          esc(part.expanded) + '</pre></details>') + '</section>').join('');
      } else content += call.declaration_sequence.map(declarationCard).join('');
    } else if (call.context.kind === 'initializer') {
      const field = call.context.field.join('.');
      content += t("<p>Current-source initializer: <code>") + esc(call.context.object) +
        (field ? '.' + esc(field) : t(" (field path unresolved)")) + '</code></p>';
      const value = call.context.elf_value;
      if (value) {
        content += t("<p class=\"meta\">Saved ELF field; association is a candidate when source correspondence is unverified.</p>") +
          t("<table><thead><tr><th>Field</th><th>Type</th><th>Saved value</th></tr></thead><tbody>") + rows(value, field) + '</tbody></table>';

      } else content += t("<p class=\"meta\">No confirmed ELF value. Compiler expansion retained below.</p>");
    } else {
      content += '<p class="meta">' + (call.context.kind === 'static_assert' ?
        t("Static assertion; no config/data field initialized here.") :
        t("Expression output; no confirmed static field.")) + '</p>';
    }
    content += '<details' + (!call.generated_objects.length ? ' open' : '') + t("><summary>Current-source compiler expansion</summary><pre>") +
      esc(formatExpansion(call.expanded)) + '</pre></details></article>';
    return content;
  }).join('');
}

function comparison(device) {
  const c = M.comparison;
  if (!c || c.status === 'unavailable') return t("<p class=\"meta\">No baseline. Showing the saved snapshot only.</p>");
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
  if (!dts) return t("<p class=\"meta\">Structural DTS ancestor; properties were not saved.</p>");
  const references = nodeReferences(dts);
  return '<p>status = <code>' + esc(dts.status) + '</code> · ' + stateName(node.device) + '</p>' +
    '<p class="meta">compatible: ' + esc(dts.compatible?.join(', ') || '(none)') + '</p>' +
    t("<h3>Merged DTS subtree</h3><pre>") + esc(subtreeText(node.path)) + '</pre>' +
    t("<h3>Final properties & sources</h3><p class=\"meta\">Locations identify final assignments. Override history and deleted properties are not retained.</p>") +
    t("<table><thead><tr><th>Property</th><th>Final value</th><th>Final assignment</th></tr></thead><tbody>") +
    Object.entries(dts.properties || {}).map(([name, value]) => '<tr' + rangeAttributes(dts.property_details?.[name]?.source ? { path: dts.property_details[name].source.path, start: dts.property_details[name].source.line, end: dts.property_details[name].source.line } : null) + '><td>' + esc(name) +
      '</td><td><pre>' + esc(value) + '</pre></td><td>' +
      (dts.property_details?.[name]?.source ? sourceLink(dts.property_details[name].source) : t("Per-property location not recorded")) +
      '</td></tr>').join('') + '</tbody></table>' +
    t("<h3>DTS references</h3>") + (references.length ? references.map(ref => '<p><code>' + esc(ref.property) +
      '</code> · ' + esc(ref.token) + ' → ' + nodeReference(ref.path) + '</p>').join('') : t("<p class=\"meta\">No resolved node references.</p>")) +
    t("<details><summary>Recorded node and property sources</summary>") +
    (dts.sources || []).map(sourceLink).join('<br>') + '</details>';
}

// A DTS subtree and its instantiated C objects are joined for navigation, but remain
// distinct evidence. A DTS node may legitimately have no linked device in this build.
function compiledStructure(node) {
  const path = node.path;
  const devices = (M.all_devices || M.devices).filter(device => device.node &&
    (device.node.path === path || device.node.path.startsWith(path === '/' ? '/' : path + '/')));
  return t("<h3>C objects for this node & children</h3><p class=\"meta\">Saved ELF initializers. DTS properties do not map one-to-one to C fields.</p>") +
    devices.map(device => {
      const object = M.objects[device.symbol];
      const fields = object?.value?.fields || {};
      const objects = ['config', 'data', 'device', 'api'].map(role => {
        const pointer = fields[role];
        const value = role === 'device' ? object : M.objects[pointer?.ref];
        return '<details' + (device.node.path === path && ['config', 'data'].includes(role) ? ' open' : '') +
          '><summary>' + role + ' · ' + esc(value?.symbol || (pointer?.null ? 'NULL' : t("Unresolved"))) + '</summary>' +
          (value ? inspect(value) : '<p>' + (pointer?.null ? 'NULL' : t("No resolved object")) + '</p>') + '</details>';
      }).join('');
      return '<details' + (device.node.path === path ? ' open' : '') + '><summary>' + esc(device.id) +
        ' · ' + stateName(device) + '</summary>' +
        (device.symbol ? objects + t("<details><summary>Other references · descriptor / tables / state</summary>") +
          (device.objects || []).filter(name => name !== device.symbol &&
            !['config', 'data', 'api'].some(role => fields[role]?.ref === name)).map(name =>
            '<p>' + link(name) + '</p>').join('') + '</details>' :
          t("<p>Final DTS retained. No device in this ELF; absence alone does not establish why.</p>")) + '</details>';
    }).join('');
}

function renderDetail() {
  const unmapped = topology.unmapped.find(device => device.id === unmappedSelection);
  const node = topology.nodes.get(selected);
  const device = unmapped || node?.device;
  if (!node && !device) {
    $('main').innerHTML = isDts ? '<h2>' + esc(M.selected_path) + t("</h2><p>Node absent from saved build DTS. Check the selected build and snapshot.</p>") : t("<h2>All macro output</h2>") + macroPreview();
    return;
  }
  const instantiated = device?.state === 'instantiated';
  const tabs = isDts ? ['node', 'dts', 'compiled', ...(instantiated ? ['config', 'data', 'device', 'api'] : [])] :
    instantiated ? ['macro', 'dts', 'compiled', 'config', 'data', 'device', 'api'] : ['macro', 'dts', 'compiled'];
  if (!tabs.includes(tab)) tab = 'dts';
  const root = M.objects[device?.symbol];
  const fields = root?.value?.fields || {};
  let content = tab === 'node' && node ? dtsDetails(node) + compiledStructure(node) :
    tab === 'compiled' && node ? compiledStructure(node) : tab === 'macro' ? macroPreview(device) : tab === 'dts' && node ? dtsDetails(node) : tab === 'device' ? inspect(root) :
    fields[tab]?.null ? '<p class="empty">' + esc(tab) + t(" = NULL (saved null reference)</p>") :
    inspect(M.objects[fields[tab]?.ref]);
  if (!instantiated && device) content += t("<p class=\"meta\">No device in this ELF; this does not establish behavior or explain its absence.</p>");
  $('main').innerHTML = '<h2>' + esc(node?.path || device.id) + '</h2><p class="meta">' +
    stateName(device) + (node?.related ? t(" · Macro match") : t(" · DTS context")) + '</p>' +
    '<div class="tabs">' + tabs.map(t => '<button data-tab="' + t + '" class="' +
      (tab === t ? 'active' : '') + '">' + t + '</button>').join('') + '</div>' + content +
    (device ? comparison(device) : '') + '<div class="inspection" id="object-detail"></div>';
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
    target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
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
  if (button.dataset.overview !== undefined) {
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
    tab = button.dataset.tab; renderDetail();
  } else if (button.dataset.unmapped) {
    selected = undefined; unmappedSelection = button.dataset.unmapped; tab = 'device'; renderDetail();
  } else if (button.dataset.object) {
    const object = M.objects[button.dataset.object];
    if (object) {
      $('object-detail').innerHTML = inspect(object);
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
  $('freshness').textContent = notes.join(' ');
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
    // Only the host can recheck live buffers. Legacy/disk-only messages keep the warning.
    if (typeof value.editor_inputs_changed === 'boolean') editorInputsChanged = value.editor_inputs_changed;
    renderFreshness();
  }
  if (value.type === 'dirty-source') {
    editorInputsChanged = value.dirty !== false;
    renderFreshness();
  }
  if (value.type === 'status-error') $('freshness').textContent = value.text;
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
