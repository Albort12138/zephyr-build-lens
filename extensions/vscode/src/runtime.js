// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { getTranslator } = require('./l10n');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const probeCode = 'import sys,json,importlib.util; print(json.dumps({"version":list(sys.version_info[:3]),"executable":sys.executable,"pyelftools":importlib.util.find_spec("elftools") is not None}))';

// Probe the interpreter with a tiny standard-library script before importing core.
// The result reports its real version/executable and whether pyelftools can be imported;
// a command named python3 alone is not proof that it is the Zephyr environment.
async function inspectPython(python, run = exec, language) {
  const t = getTranslator(language);
  let info;
  try { info = JSON.parse((await run(python, ['-c', probeCode], { timeout: 10000, maxBuffer: 8192, windowsHide: true })).stdout); }
  catch { throw new Error(t('Cannot start Python: {0}', python)); }
  if (!Array.isArray(info.version) || info.version[0] < 3 || info.version[0] === 3 && info.version[1] < 12) {
    throw new Error(t('{0}: Python {1}; Python 3.12 or newer is required.', python, (info.version || []).join('.')));
  }
  if (!info.pyelftools) throw new Error(t('{0}: pyelftools is missing. Choose the Zephyr build Python environment.', python));
  return { ...info, command: python };
}

// An explicit user interpreter is authoritative: report its failure instead of
// silently using another Python. Otherwise try recorded build interpreters, then PATH.
// Legacy CMake metadata is consulted only when its bytes match the snapshot's hash.
async function resolveRuntime(snapshot, preferred, run = exec, language) {
  const t = getTranslator(language);
  if (preferred) {
    try { return await inspectPython(preferred, run, language); }
    catch (error) { throw new Error(error.message + ' ' + t('Run Zephyr Build Lens: Choose Python Interpreter… to change it.')); }
  }
  let config = snapshot.build.configuration;
  if (!config) {
    const cachePath = path.join(snapshot.build.directory, 'CMakeCache.txt');
    try {
      const bytes = await fs.readFile(cachePath);
      const recorded = snapshot.inputs?.files?.[cachePath];
      if (recorded && crypto.createHash('sha256').update(bytes).digest('hex') === recorded) {
        config = Object.fromEntries([...bytes.toString().matchAll(/^([^/#][^:]*):[^=]*=(.*)$/gm)].map(match => [match[1], match[2]]));
      }
    } catch { /* Missing legacy metadata falls back to runtime discovery. */ }
  }
  const candidates = [config?.Python3_EXECUTABLE, config?._Python3_EXECUTABLE, config?.PYTHON_EXECUTABLE, 'python3.12', 'python3', 'python'].filter(Boolean);
  const errors = [];
  for (const python of new Set(candidates)) {
    try { return await inspectPython(python, run, language); }
    catch (error) { errors.push(error.message); }
  }
  throw new Error(t('Python 3.12+ with pyelftools not found. Run Zephyr Build Lens: Choose Python Interpreter…') + '\n' + errors.join('\n'));
}

module.exports = { inspectPython, resolveRuntime };
