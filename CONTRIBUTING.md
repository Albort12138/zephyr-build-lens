<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing

Use Python 3.12+ and Node.js 22+. Install `python -m pip install -e '.[dev]'` and `npm ci` at the
repository root. Runtime dependency declarations live in `pyproject.toml`; Node development tools
are locked in `package-lock.json`. The extension manifest is under `extensions/vscode/`.

## Development entry points

| Task | Entry point |
| --- | --- |
| CLI | `zephyr-build-lens`, or `python -m zephyr_build_lens` after installation |
| Build registration | `zephyr-build-lens-integration` |
| Python implementation | `src/zephyr_build_lens/` |
| VS Code adapter | `extensions/vscode/src/extension.js` |
| Optional native view | `native/macos/Preview.swift` |
| Extension host debugging | Root `.vscode/launch.json` |
| Universal VSIX | `python tools/package_extension.py --development --output dist/extension` |

`tools/test.py --portable` runs tests that need no Zephyr checkout or compiler, plus all JavaScript
unit tests. Full checks require explicit `--compiler` and `--zephyr` (or `DEVICE_PREVIEW_TEST_CC`
and `ZEPHYR_BASE`). The compiler must produce ELF: Apple's `gcc` alias is Clang and ordinary
Windows MinGW compilation produces PE, so use an Arm GCC cross compiler on those hosts.

The full Python suite exercises real linked field values, macro tracing/cache invalidation and
Devicetree merge behavior. JavaScript tests emulate host events and Windows paths; they do not
establish native GUI or hardware behavior. Host tests live in `tests/host/`, use an isolated VS Code
profile, and must not replace the maintainer's normal extension installation.

Run `ruff check src tests/python tools native/macos` for basic Python errors. Long-standing source
formatting is retained; whole-file formatter changes are separate work. Run `python -m build` to
produce a wheel/source archive and verify that resources are included.

## Changes and evidence

Preserve explicit review scope, baseline, source identity and build identity. Never treat cached or
provisional results as verified. Do not infer exact field impact from names alone. Keep snapshot
schema identifiers and `devicePreview.*` settings compatible unless a migration is documented.

Explain the behavior change and the relevant checks. Distinguish source review, tests, compilation,
native host UI, and physical-board validation. Include a small reproducer with public code where
possible. Keep changes focused and retain existing license and attribution notices.

Do not commit build directories, real device snapshots, private source/SDK material, credentials or
machine-specific settings. Generated development artifacts belong in ignored `dist/`, `build/` or
`.artifacts/`. A fixture should be synthetic or otherwise licensed for public distribution.

## Before the first public release

The current manifest deliberately retains the local test Publisher. Set the final Publisher and
repository URL when assembling a public package; `tools/package_extension.py` rejects a public
package without those values. Publication and remote repository creation are maintainer actions.
