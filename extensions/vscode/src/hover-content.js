// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const { getTranslator, evidenceText } = require('./l10n');
const { formatExpansion } = require('./expansion');
const { objectTree, relatedDtsTree, shortSymbol } = require('./structure');

// Only these trusted command IDs can be invoked by links inside our Markdown.
// Rendering is pure: it transforms a selection model into text and never calls Python.
const commands = ['devicePreview.focusBuildHover', 'devicePreview.dismissBuildHover',
  'devicePreview.openDetails', 'devicePreview.selectSnapshot'];
const text = value => String(value ?? '').replace(/[\\`*_{}\[\]()#+.!<>|~]/g, '\\$&');
const link = (label, command, args = [], title = '') => `[${label}](command:${command}?${encodeURIComponent(JSON.stringify(args))}${title ? ' "' + title.replace(/["\\]/g, '\\$&') + '"' : ''})`;
// Choose a fence longer than any backtick run in source text, so an embedded macro
// cannot close the code block and inject Markdown command links.
function code(value, language = '') {
  const body = String(value);
  const runs = body.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(3, ...runs.map(run => run.length + 1)));
  return `${fence}${language}\n${body}\n${fence}\n`;
}
function fields(value, t = word => word) {
  if (!value) return '?';
  if (value.null) return 'NULL';
  if (value.value_hex !== undefined) return value.value_hex + (value.signed_value !== undefined ? ` (${t('signed')} ${value.signed_value})` : '');
  if (value.ref || value.symbol) return '&' + (value.ref || value.symbol);
  if (value.items) return '{ ' + value.items.slice(0, 6).map(item => fields(item, t)).join(', ') + ' }';
  if (value.value !== undefined) return String(value.value);
  return value.address || '?';
}

function dependencyLinks(model, device, token, t) {
  const root = model.objects?.[device.symbol];
  const target = root?.value?.fields?.deps?.ref;
  const deps = model.objects?.[target]?.dependencies;
  if (deps?.status !== 'resolved') return '';
  const labels = { required: ['🟦', 'Direct Dependencies'], injected: ['🟧', 'Injected Dependencies'], supported: ['🟩', 'Supported'] };
  return '**' + text(t('Device dependencies')) + '**\n\n' + deps.groups.map(group => {
    const entries = group.items.slice(0, 6).map(item => {
      const label = item.path || item.device;
      return '`' + item.handle + '` → ' + (label ? link(text(label), commands[2],
        [token, { path: item.path, object: item.device }]) : text(t(item.handle === 0 ? 'Reserved slot' : 'Unresolved handle')));
    });
    if (group.items.length > 6) entries.push(link(t('More in details'), commands[2], [token, { object: target }]));
    const [color, label] = labels[group.kind];
    return color + ' ' + text(t(label)) + ' (' + group.items.length + ') · ' + (entries.join(' · ') || text(t('Empty group')));
  }).join('  \n');
}

// DTS ancestry and C pointer edges are rendered separately. Invocation outlines retain
// compiler emission order; objectTree follows saved ELF references within each item.
// Current function/macro text is not substituted for an ELF-derived field value.
function renderBuildHover(model, token, language = model.uiLanguage) {
  const t = getTranslator(language);
  const identity = model.identity || {};
  const pending = model.freshness?.status === 'pending';
  const snapshotOnly = model.preview?.phase === 'snapshot';
  const invocations = model.invocations || [];
  const call = invocations[0];
  const macro = model.selection?.macro?.name;
  const subject = snapshotOnly ? t('Build snapshot') : macro && invocations.length === 1 && call.arguments
    ? `${macro}(${Object.values(call.arguments).join(', ')})` : macro || model.selected_path || t('C objects');
  const status = [];
  if (pending) status.push(t('Revalidating current inputs…'));
  if (model.freshness?.status === 'stale' || (pending && model.preview?.previous_status === 'stale')) status.push(t('Stale snapshot'));
  if (model.editor_inputs_changed) status.push(t('Source edited'));
  if (model.freshness?.latest_build_attempt || (model.freshness?.build_graph_state && model.freshness.build_graph_state !== 'elf_target_completed')) status.push(t('Showing the previous build'));
  const correspondence = model.freshness?.build_source_correspondence || model.build?.source_correspondence;
  if (!['recorded_success_observed_inputs_match', 'recorded_build_graph_observed_inputs_match'].includes(correspondence) || /candidate/.test(model.precision || '')) status.push(t('Source unverified'));
  if (model.comparison?.status === 'unavailable') status.push(t('No baseline'));
  const out = ['**' + text(subject) + '**  \n' + ['Zephyr Build Lens', model.build?.board].filter(Boolean).map(text).join(' · ')];
  if (status.length) out.push(text(status.join(' · ')));
  out.push([
    pending ? t('Details after validation') : link(t('Details'), commands[2], [token]),
    link(t('Keep open'), commands[0], [token], t('Focus this hover. Scrolling, clicking source or leaving the editor may dismiss it; this is not a permanent pin.')),
    link(t('Snapshot'), commands[3]), link(t('Close'), commands[1]),
  ].join(' · '));
  if (snapshotOnly) {
    out.push(text(t('Saved build loaded. Selection associations are still being resolved.')));
    out.push(code([model.build?.directory, identity.application, identity.snapshot_created_at,
      model.snapshot_id].filter(Boolean).join('\n')));
    return out.join('\n\n');
  }
  if (pending) out.push(text(t('Previous query output. Source, macro associations and review scope are being checked.')));
  const notes = (model.warnings || []).filter(value => !/^(快照已过期|构建时源码一致性未验证)/.test(value));
  for (const note of notes.slice(0, 3)) out.push(text(evidenceText(note, t)));

  // Put linked values within the first screen. A command link always retains
  // the original selection token, even when another device is the destination.
  const fieldCalls = invocations.filter(item => item.context?.kind === 'initializer');
  if (fieldCalls.length) {
    out.push('**' + t('Initializer fields · saved ELF') + '**');
    out.push(code(fieldCalls.slice(0, 12).map(item => {
      const field = Array.isArray(item.context.field) ? item.context.field.join('.') : item.context.field || '?';
      return `${shortSymbol(item.context.object)}.${field} = ${fields(item.context.elf_value, t)}`;
    }).join('\n')));
  }
  const devices = (model.devices || []).filter(device => !call || (call.devices || []).includes(device.id));
  for (const device of devices.slice(0, 2)) {
    const path = device.node?.path || device.id;
    out.push('**' + text(t('Saved ELF initializers')) + '** · ' + text(path));
    if (device.symbol) {
      const links = pending ? '' : dependencyLinks(model, device, token, t);
      out.push(code(objectTree(model, device.symbol, t, { maxLines: 18, showDependencies: !links })));
      if (links) out.push(links);
    } else out.push(text(t('Not instantiated in this image')));
  }
  if (devices.length > 2) out.push(text(t('{0} more devices in Details', devices.length - 2)));

  if (call) {
    const sequence = call.declaration_sequence || [];
    out.push('**' + text(t(pending ? 'Previous macro expansion · revalidating' : 'Current-source compiler expansion')) + '**');
    if (sequence.length) {
      const entries = sequence.slice(0, 8);
      out.push(code(entries.map((entry, i) => `${i + 1}. ${entry.kind === 'function' ? 'fn' : 'obj'}  ${shortSymbol(entry.symbol)}`).join('\n')));
      if (entries.length < sequence.length) out.push(text(t('More in details')));
      const owned = new Set(devices.flatMap(device => device.objects || [device.symbol,
        ...Object.values(model.objects?.[device.symbol]?.value?.fields || {}).map(value => value.ref).filter(Boolean)]));
      const otherObjects = sequence.filter(item => item.kind !== 'function' && !owned.has(item.symbol) && model.objects?.[item.symbol]);
      if (otherObjects.length) out.push('**' + t('Saved ELF initializers') + '**');
      for (const entry of otherObjects.slice(0, 2)) {
        out.push(code(objectTree(model, entry.symbol, t, { maxLines: 12 })));
      }
      const functions = sequence.filter(entry => entry.kind === 'function');
      if (functions.length) out.push('**' + t(pending ? 'Functions · previous preprocessing' : 'Functions · current source') + '**');
      for (const entry of functions.slice(0, 2)) {
        const source = String(entry.expanded || entry.symbol);
        out.push(code(source.slice(0, 900), 'c'));
        out.push(text(pending ? t('Previous macro expansion · revalidating') : entry.function
          ? t('Linked function reference recorded; body shown from current preprocessing.') : t('No saved linked-function evidence.')));
        if (source.length > 900) out.push(text(t('More in details')));
      }
    } else {
      const source = formatExpansion(String(call.expanded || ''));
      out.push(code(source.slice(0, 900), 'c'));
      if (source.length > 900) out.push(text(t('More in details')));
      if (call.context?.kind !== 'initializer') out.push(text(t(call.context?.kind === 'static_assert'
        ? 'Static assertion · no field initialized here' : 'Expression output · not a device declaration')));
    }
    if (invocations.length > 1) out.push(text(t('{0} more expansions in Details', invocations.length - 1)));
  }
  out.push('**Devicetree**\n\n' + code(relatedDtsTree(model, t)));
  const app = String(identity.application || '').split(/[\\/]/).filter(Boolean).pop();
  const provenance = [app, String(model.snapshot_id || '').slice(0, 12), identity.snapshot_created_at].filter(Boolean);
  if (provenance.length) out.push(provenance.map(text).join(' · '));
  return out.join('\n\n');
}

module.exports = { renderBuildHover, commands, text, code, fields };
