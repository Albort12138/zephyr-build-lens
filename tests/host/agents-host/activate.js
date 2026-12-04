// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs/promises');
const vscode = require('vscode');

exports.activate = async () => {
  const result = process.env.DEVICE_PREVIEW_TEST_RESULT;
  if (!process.env.DEVICE_PREVIEW_REVIEW_FIXTURE || !result) return;
  try {
    const entry = { hover: '../hover-integration', multidiff: '../multidiff-integration' }[process.env.DEVICE_PREVIEW_TEST_KIND] || '../review-integration';
    await require(entry).run();
    await fs.writeFile(result + '.status.json', JSON.stringify({ status: 'passed' }));
  } catch (error) {
    await fs.writeFile(result + '.status.json', JSON.stringify({ status: 'failed', error: error.stack }));
  } finally {
    await vscode.commands.executeCommand('workbench.action.closeWindow');
  }
};
