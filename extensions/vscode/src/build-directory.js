// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { getTranslator } = require('./l10n');
const { pathKey, samePath } = require('./path-identity');

async function canonical(filename) {
  try { return await fs.realpath(filename); }
  catch (error) { if (error.code === 'ENOENT') return path.resolve(filename); throw error; }
}

// A report path is not a build identity. Read actual cache metadata before offering
// any source/build route; snapshot references are candidates requiring user selection.
async function readBuild(directory, source, t) {
  const text = await fs.readFile(path.join(directory, 'CMakeCache.txt'), 'utf8');
  // Parse each line separately: a negated character class can otherwise consume
  // blank lines and CMake comments into the next cache key. CRLF is accepted too.
  const configuration = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([^/#][^:]*):[^=]*=(.*)$/);
    if (match) configuration[match[1]] = match[2];
  }
  if (!configuration.ZEPHYR_BASE) {
    throw new Error(t('This cache is not a Zephyr image build: {0}. Choose the image/domain directory whose cache contains ZEPHYR_BASE.', directory));
  }
  if (!samePath(await canonical(configuration.ZEPHYR_BASE), await canonical(source))) {
    throw new Error(t('The selected build belongs to another source workspace: {0}. Open its Zephyr source workspace or choose a matching build.', configuration.ZEPHYR_BASE));
  }
  return { directory: await canonical(directory), configuration };
}

// Inspect only a direct snapshot and immediate child directories (at most 64).
// Do not recursively guess a Twister/sysbuild image or select the newest board.
async function inspectBuildDirectory(directory, source, language) {
  const t = getTranslator(language);
  directory = path.resolve(directory);
  try { return { build: await readBuild(directory, source, t), candidates: [] }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const files = [path.join(directory, 'snapshot.json')];
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    files.push(...entries.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 64).map(entry => path.join(directory, entry.name, 'snapshot.json')));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const candidates = new Map();
  for (const filename of files) {
    let snapshot;
    try {
      // A bounded scan is enough for extraction report folders; malformed or stale
      // snapshots cannot authorize registration or cause config writes.
      const stat = await fs.stat(filename);
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) continue;
      snapshot = JSON.parse(await fs.readFile(filename, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
    if (!snapshot || snapshot.schema !== 'zephyr-device-preview/1' || typeof snapshot.build?.directory !== 'string'
      || !path.isAbsolute(snapshot.build.directory) || typeof snapshot.source?.workspace !== 'string'
      || !path.isAbsolute(snapshot.source.workspace)) continue;
    if (!samePath(await canonical(snapshot.source.workspace), await canonical(source))) continue;
    let build;
    try { build = await readBuild(snapshot.build.directory, source, t); }
    catch { continue; } // Cache missing/mismatched: never offer this as a usable build.
    const key = pathKey(build.directory);
    if (candidates.has(key)) candidates.get(key).snapshots.push(filename);
    else candidates.set(key, { ...build, snapshots: [filename] });
  }
  if (candidates.size) return { candidates: [...candidates.values()] };
  throw new Error(t('{0} is not a configured Zephyr build directory: CMakeCache.txt is missing. Select the directory used by west build -d, or choose Enable for future builds. Snapshot/report folders are not build directories.', directory));
}

module.exports = { inspectBuildDirectory };
