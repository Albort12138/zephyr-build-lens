// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';

function shortSymbol(symbol, limit = 68) {
  const value = String(symbol || '');
  return value.length <= limit ? value : value.slice(0, 36) + '…' + value.slice(-24);
}

// DWARF field order and pointer edges are preserved; this is not DTS containment.
// Render the saved typed object graph with explicit cycle/depth/line limits. The
// seen set follows the current recursion path; shared objects may be shown elsewhere.
// This bounded text view prevents a parent/device reference cycle from flooding Hover.
function objectTree(model, symbol, t = value => value, { maxLines = 80, maxDepth = 5, showDependencies = true } = {}) {
  const graph = model.objects || {};
  const devices = model.all_devices || model.devices || [];
  const lines = [];
  let omitted = false;
  const add = line => {
    if (lines.length >= maxLines) { omitted = true; return false; }
    lines.push(line); return true;
  };
  const labelFor = ref => {
    const device = devices.find(item => item.symbol === ref);
    return device ? ` → ${device.node?.path || device.id}` : '';
  };
  function visit(name, value, prefix, last, depth, seen, root = false, limit = maxLines, expand = true) {
    if (!value) { add(prefix + (root ? '' : last ? '└─ ' : '├─ ') + name + ' : ' + t('Unresolved')); return; }
    const lead = root ? '' : last ? '└─ ' : '├─ ';
    const next = prefix + (root ? '' : last ? '   ' : '│  ');
    const type = value.type ? ` : ${value.type}` : '';
    let result = `${prefix}${lead}${name}${type}`;
    let target;
    if (value.null) result += ' = NULL';
    else if (value.ref || value.symbol) {
      const ref = value.ref || value.symbol;
      result += ` → ${shortSymbol(ref)}${value.offset ? ` + ${value.offset}` : ''}${labelFor(ref)}`;
      target = graph[ref];
      if (target?.value?.type) result += ` [${target.value.type}]`;
      // Device references remain arrows, not nested DTS children or recursively copied devices.
      if (devices.some(device => device.symbol === ref)) target = undefined;
      if (seen.has(ref)) { result += ` (${t('shared reference')})`; target = undefined; }
    } else if (value.value_hex !== undefined) {
      result += ' = ' + value.value_hex + (value.signed_value !== undefined ? ` (${t('signed')} ${value.signed_value})` : '');
    } else if (value.value !== undefined) result += ' = ' + JSON.stringify(value.value);
    else if (value.kind === 'pointer' || value.kind === 'function') result += ' = ' + (value.address || '?');
    if (!value.fields && !value.items && !value.null && !value.ref && !value.symbol && value.value === undefined && value.value_hex === undefined && !['pointer', 'function'].includes(value.kind)) {
      result += ' = ?' + (value.unresolved ? ` (${value.unresolved})` : '');
    }
    if (value.kind === 'union') result += ` (${t('union · active member unknown')})`;
    if (value.kind === 'array') result += ` [${value.count ?? value.items?.length ?? '?'}]`;
    if (!add(result) || !expand) return;
    if (target && depth > 1 && target.value?.kind !== 'array') return;
    const actual = target?.value || value;
    const deps = (target || graph[symbol])?.dependencies;
    if ((target || root) && deps?.status === 'resolved') {
      if (!showDependencies) return;
      const labels = { required: 'Direct Dependencies', injected: 'Injected Dependencies', supported: 'Supported' };
      for (const group of deps.groups) {
        if (!add(next + '├─ ' + t(labels[group.kind]) + ` [${group.items.length}]`)) break;
        for (const item of group.items.slice(0, 6)) {
          add(next + '│  └─ ' + `[${item.index}] ${item.handle}` + (item.path ? ` → ${item.path}` :
            item.device ? ` → ${shortSymbol(item.device)}` : ' · ' + t(item.handle === 0 ? 'Reserved slot' : 'Unresolved handle')));
        }
        if (group.items.length > 6) { omitted = true; }
      }
      add(next + '└─ Z_DEVICE_DEPS_SEP = -32768 · Z_DEVICE_DEPS_ENDS = 32767');
      return;
    }
    const childSeen = new Set(seen);
    if (target) childSeen.add(target.symbol || value.ref);
    let children = actual.fields ? Object.entries(actual.fields) : (actual.items || []).map((item, i) => [`[${i}]`, item]);
    if (!children.length) return;
    if (depth >= maxDepth) { add(next + '└─ … ' + t('More in details')); return; }
    if (name === 'api' && children.length > 6) { children = children.slice(0, 6); omitted = true; }
    if (actual.kind === 'array' && children.length > 6) { children = children.slice(0, 6); omitted = true; }
    const branchLimit = target ? Math.min(limit, lines.length + 24) : limit;
    let cut = false;
    children.forEach(([key, child], index) => {
      if (lines.length >= branchLimit) { cut = true; return; }
      visit(key, child, next, index === children.length - 1, depth + 1, childSeen, false, branchLimit, actual.kind !== 'union');
    });
    if (cut) { omitted = true; if (lines.length < maxLines) add(next + '└─ … ' + t('More in details')); }
  }
  const object = graph[symbol];
  visit(shortSymbol(symbol), object?.value, '', true, 0, new Set([symbol]), true);
  if (omitted) lines.push('… ' + t('More in details'));
  return lines.join('\n');
}

// Keep enough ancestors to explain node identity, while marking actually related
// nodes. This outline does not turn a shared controller pointer into DTS containment.
function relatedDtsTree(model, t = value => value) {
  const entries = new Map();
  for (const device of model.devices || []) {
    const path = device.node?.path;
    if (!path) continue;
    const parts = path.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      const parent = current || '/'; current += '/' + part;
      if (!entries.has(current)) entries.set(current, { path: current, parent, name: part, children: [] });
    }
    const entry = entries.get(path);
    if (entry) entry.device = device;
    else if (path === '/') entries.set('/', { path: '/', name: '/', children: [], device });
  }
  if (!entries.size) return t('No DTS mapping');
  for (const entry of entries.values()) {
    if (!entry.device) entry.device = (model.all_devices || []).find(device => device.node?.path === entry.path);
  }
  const root = entries.get('/') || { path: '/', name: '/', children: [] };
  for (const entry of entries.values()) {
    if (entry !== root) (entries.get(entry.parent) || root).children.push(entry);
  }
  let start = root;
  // Collapse structural ancestors into one complete path; preserve every actual branch.
  while (!start.device && start.children.length === 1) start = start.children[0];
  const lines = [];
  function walk(entry, prefix, last, top = false) {
    if (lines.length >= 24) return;
    const labels = entry.device?.node?.labels || [];
    const state = entry.device && entry.device.state !== 'instantiated' ? ` · ${t(entry.device.state === 'disabled_in_built_dts' ? 'disabled' : 'not instantiated')}` : '';
    lines.push(prefix + (top ? '' : last ? '└─ ' : '├─ ') + (top ? entry.path : entry.name)
      + (labels.length ? ` (${labels.join(', ')})` : '') + state);
    entry.children.forEach((child, i) => walk(child, prefix + (top ? '' : last ? '   ' : '│  '), i === entry.children.length - 1));
  }
  walk(start, '', true, true);
  if (entries.size > 24) lines.push('… ' + t('More in details'));
  return lines.length ? lines.join('\n') : t('No DTS mapping');
}

module.exports = { objectTree, relatedDtsTree, shortSymbol };
