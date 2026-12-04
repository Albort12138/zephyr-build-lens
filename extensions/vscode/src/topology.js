// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';

// DTS paths define containment. Config parent/supply references do not redefine this tree.
// Build a DTS containment tree from absolute node paths, adding context ancestors.
// C object references (parent/supply/API) do not define DTS parent-child ownership.
// This function is also embedded in the Webview, so it must not depend on Node APIs.
function buildTopology(devices, relatedIds) {
  const related = new Set(relatedIds);
  const nodes = new Map();
  function ensure(path) {
    if (nodes.has(path)) return nodes.get(path);
    const parent = path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/';
    const node = { path, name: path === '/' ? '/' : path.split('/').pop(), parent,
      children: [], device: null, related: related.has(path), context: true };
    nodes.set(path, node);
    if (parent !== null) ensure(parent).children.push(node);
    return node;
  }
  const unmapped = [];
  for (const device of devices) {
    if (!device.node?.path?.startsWith('/')) { unmapped.push(device); continue; }
    const node = ensure(device.node.path);
    node.device = device;
    node.context = false;
    node.related = related.has(device.id);
  }
  const visible = new Set();
  function descendants(node) {
    visible.add(node.path);
    node.children.forEach(descendants);
  }
  for (const node of nodes.values()) {
    if (!node.related) continue;
    descendants(node);
    for (let ancestor = node; ancestor; ancestor = nodes.get(ancestor.parent)) {
      visible.add(ancestor.path);
    }
  }
  return { root: nodes.get('/') || null, nodes, visible, unmapped };
}

module.exports = { buildTopology };
