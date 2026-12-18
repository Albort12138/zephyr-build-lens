// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const { getTranslator, evidenceText } = require('./l10n');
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
function fields(value, devices = []) {
  if (!value) return '?';
  if (value.null) return 'NULL';
  if (value.value_hex !== undefined) return value.value_hex + (value.signed_value !== undefined ? ` (signed ${value.signed_value})` : '');
  if (value.ref || value.symbol) return '&' + (value.ref || value.symbol);
  if (value.items) return '{ ' + value.items.slice(0, 6).map(item => fields(item, devices)).join(', ') + ' }';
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
    return color + ' ' + text(t(label)) + ': ' + (entries.join(' · ') || text(t('Empty group')));
  }).join('\n\n');
}

// DTS ancestry and C pointer edges are rendered separately. Invocation outlines retain
// compiler emission order; objectTree follows saved ELF references within each item.
// Current function/macro text is not substituted for an ELF-derived field value.
function renderBuildHover(model, token, language = model.uiLanguage) {
  const t = getTranslator(language);
  const identity = model.identity || {};
  const pending = model.freshness?.status === 'pending';
  const title = model.preview?.phase === 'snapshot' ? t('Build snapshot')
    : model.selection?.macro?.name || model.selected_path || 'Device';
  const status = [];
  if (pending) status.push(t('Revalidating current inputs…'));
  if (model.freshness?.status === 'stale') status.push(t('Stale snapshot'));
  if (!['recorded_success_observed_inputs_match', 'recorded_build_graph_observed_inputs_match'].includes(model.build?.source_correspondence) || /candidate/.test(model.precision || '')) status.push(t('Source unverified'));
  if (model.comparison?.status === 'unavailable') status.push(t('No baseline'));
  const out = [
    '**Zephyr Build Lens** · ' + text(model.build?.board),
    '**' + text(title) + '**',
    link(t('Keep open'), commands[0], [token], t('Focus this hover. Scrolling, clicking source or leaving the editor may dismiss it; this is not a permanent pin.'))
      + ' · ' + (pending ? t('Details after validation') : link(t('Details'), commands[2], [token])) + ' · ' + link(t('Snapshot'), commands[3])
      + ' · ' + link(t('Close'), commands[1]),
  ];
  if (status.length) out.push('**' + text(status.join(' · ')) + '**');
  out.push(text(t('Saved ELF values · data = image initializer')));
  if (model.preview?.phase === 'snapshot') {
    out.push(text(t('Saved build loaded. Selection associations are still being resolved.')));
    out.push(code([model.build?.directory, identity.application, identity.snapshot_created_at,
      model.snapshot_id].filter(Boolean).join('\n')));
    return out.join('\n\n');
  }
  if (pending) out.push(text(t('Previous query output. Source, macro associations and review scope are being checked.')));
  const notes = (model.warnings || []).filter(value => !/^(快照已过期|构建时源码一致性未验证)/.test(value));
  for (const note of notes.slice(0, 3)) out.push(text(evidenceText(note, t)));
  out.push('**DTS**\n\n' + code(relatedDtsTree(model, t)));

  const invocations = model.invocations || [];
  const shown = invocations.slice(0, 1);
  if (shown.length) {
    for (const call of shown) {
      const args = Object.values(call.arguments || {}).join(', ');
      out.push('---\n**' + text(t('Expansion {0}', String(call.id ?? invocations.indexOf(call)) + ' · ' + args)) + '**');
      const sequence = call.declaration_sequence || [];
      if (sequence.length) {
        // This outline preserves emission order; the object tree below follows real pointer edges.
        out.push(code(sequence.map((entry, index) => `${index + 1}. ${entry.kind === 'function' ? 'fn' : 'obj'}  ${shortSymbol(entry.symbol)}`).join('\n')));
        const callDevices = (model.devices || []).filter(device => (call.devices || []).includes(device.id));
        for (const device of callDevices.slice(0, 2)) {
          out.push('**' + text((device.node?.labels || []).join(', ') || device.node?.path || device.id) + '**');
          if (device.symbol) {
            out.push(code(objectTree(model, device.symbol, t)));
            if (!pending) out.push(dependencyLinks(model, device, token, t));
          }
          else out.push(text(t('Not instantiated in this image')));
        }
        // Also retain non-device declarations and generated functions.
        const owned = new Set(callDevices.flatMap(device => device.objects || [device.symbol,
          ...Object.values(model.objects?.[device.symbol]?.value?.fields || {}).map(value => value.ref).filter(Boolean)]));
        for (const entry of sequence.filter(item => item.kind !== 'function' && !owned.has(item.symbol)).slice(0, 2)) {
          out.push(code(objectTree(model, entry.symbol, t)));
        }
        const functions = sequence.filter(entry => entry.kind === 'function');
        if (functions.length) {
          out.push('**' + t(pending ? 'Functions · previous preprocessing' : 'Functions · current source') + '**');
          for (const entry of functions.slice(0, 2)) {
            out.push(code(String(entry.expanded || entry.symbol).slice(0, 900), 'c'));
            out.push(text(pending ? t('Previous macro expansion · revalidating') : entry.function ? t('Linked function reference recorded; body shown from current preprocessing.') : t('No saved linked-function evidence.')));
            if ((entry.expanded || '').length > 900) out.push(text(t('More in details')));
          }
        }
      } else {
        out.push(code(String(call.expanded || '').slice(0, 900), 'c'));
        out.push(text(call.context?.kind === 'static_assert' ? t('Static assertion · no field initialized here') : t('Expression output · not a device declaration')));
      }
    }
    const fieldCalls = invocations.filter(call => call.context?.kind === 'initializer');
    if (fieldCalls.length) {
      out.push('**' + t('Initializer fields · saved ELF') + '**');
      out.push(code(fieldCalls.slice(0, 12).map(call => {
        const field = Array.isArray(call.context.field) ? call.context.field.join('.') : call.context.field || '?';
        return `${shortSymbol(call.context.object)}\n  .${field} = ${fields(call.context.elf_value)}`;
      }).join('\n')));
    }
    if (invocations.length > shown.length) out.push(text(t('{0} more expansions in Details', invocations.length - shown.length)));
  } else {
    for (const device of (model.devices || []).slice(0, 2)) {
      out.push('**' + text(device.node?.path || device.id) + '**');
      if (device.symbol) {
        out.push(code(objectTree(model, device.symbol, t)));
        if (!pending) out.push(dependencyLinks(model, device, token, t));
      }
      else out.push(text(t('Not instantiated in this image')));
    }
    if ((model.devices || []).length > 2) out.push(text(t('{0} more devices in Details', model.devices.length - 2)));
  }
  // Build provenance remains visible without repeating long paths throughout the hover.
  out.push('---\n' + text(String(model.snapshot_id || '').slice(0, 12)) + ' · '
    + text(identity.snapshot_created_at || t('Time not recorded')));
  out.push(text(String(identity.application || t('Application not recorded')).split('/').pop())
    + (pending ? '' : ' · ' + link(t('Build & evidence'), commands[2], [token])));
  return out.join('\n\n');
}

module.exports = { renderBuildHover, commands, text, code, fields };
