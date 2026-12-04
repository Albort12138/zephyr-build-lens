// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const chinese = require('../l10n/bundle.l10n.zh-cn.json');
const evidenceEnglish = require('../l10n/evidence.en.json');

// VS Code language tags select the supported display bundle. Unknown locales fall
// back to English; source identifiers and raw evidence must not be translated.
function normalizeLanguage(language) {
  return /^(zh-cn|zh-hans)(-|$)/i.test(String(language || '').replace(/_/g, '-')) ? 'zh-cn' : 'en';
}

// This pure formatter is also embedded in the Webview; only product strings call it.
// This pure function is serialized with toString into the browser page. It receives
// its dictionary explicitly and cannot close over a Node-only module or filesystem.
function createTranslator(language, bundle = {}) {
  return (message, ...args) => {
    const localized = language === 'zh-cn' ? bundle[message] || message : message;
    return localized.replace(/\{(\d+)\}/g, (match, index) => index < args.length ? String(args[index]) : match);
  };
}
function getTranslator(language) { return createTranslator(normalizeLanguage(language), chinese); }

function evidenceText(value, t) { return t(evidenceEnglish[value] || String(value || '')); }

module.exports = { evidenceText, normalizeLanguage, createTranslator, getTranslator, chinese };
