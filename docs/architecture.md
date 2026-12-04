<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Architecture and directory guide

```mermaid
flowchart TB
  V[extensions/vscode: editor adapter] --> C[src/zephyr_build_lens/cli.py: JSON commands]
  A[Standalone CLI / coding agent] --> C
  Z[zephyr/CMakeLists.txt: build targets] --> I[build_integration.py: capture and snapshot]
  I --> C
  C --> M[model / selection / dts_preview]
  M --> E[elf.py: actual linked bytes and DWARF]
  M --> P[macro_trace.py: selected compiler preprocessing]
  M --> R[evidence.py: scope and identity checks]
  C --> H[report.py and resources/template.html]
  V --> N[native/macos: optional presentation]
```

## Ownership

| Directory | Owns | Does not own |
| --- | --- | --- |
| `src/zephyr_build_lens/` | Parsing, source/build/review evidence, CLI and build lifecycle | Editor UI or guesses about constants |
| `src/zephyr_build_lens/zephyr/` | CMake module metadata and snapshot build targets | Changes to official west build |
| `extensions/vscode/src/` | Document selection, settings, process calls and presentation | A second parser |
| `extensions/vscode/assets/`, `l10n/` | Original icon and display translations | Runtime device values |
| `native/macos/` | Optional local floating view | Builds or config interpretation |
| `tests/python/` | Core contracts, real ELF/preprocessor fixtures | Hardware proof |
| `tests/vscode/` | Adapter behavior, cancellation and portable path contracts | Real OS pointer behavior |
| `tests/host/` | Explicit isolated VS Code integration probes | Automatic assumptions about host selection interfaces |
| `tools/` | Repository checks and distribution assembly | Firmware build policy |
| `docs/` | User, implementation, development and release documentation | Private validation artifacts |

## Three installed layouts

The source package lives at `src/zephyr_build_lens`. A Python wheel installs this same package,
including `resources/template.html` and `zephyr/` data. Console scripts call its `main` functions.

The VSIX vendors that exact package at `core/zephyr_build_lens`. The extension resolves the CLI
there; F5 development resolves it under the repository's `src/`. Direct invocation bootstraps only
the package parent, so no import depends on the current working directory.

Build registration copies a content-addressed runtime to `.west/build-lens/runtime/<identity>`.
It contains `core/zephyr_build_lens`, `zephyr/` and `settings.json`. CMake reads this stable settings
file and invokes the package's build lifecycle script. Removing/updating an editor does not remove
that runtime. Re-enabling can install a new identity without overwriting earlier snapshots.

## Interfaces to preserve

The CLI accepts explicit build/review/selection arguments and writes UTF-8 JSON for query commands.
The extension retains document/position and snapshot identity across Hover → Details. It does not
require a TextEditor for passive Hover. Context-menu Inspect requires a matching native provider
callback; a host that does not provide one receives a diagnostic, not another file's cursor.

Snapshot schema identifiers remain `zephyr-device-preview/1` and related legacy identifiers.
Settings and commands retain `devicePreview.*` for compatibility; product/repository naming is
Zephyr Build Lens. Package and extension release versions are 26.0.0.

Compiler output establishes expanded declarations and associations; saved ELF supplies typed values.
Current function text is not substituted for saved binary behavior. `data` is an initializer, not
live state. No static change does not establish absence of behavioral impact.

See [the Chinese implementation guide](zh-CN/IMPLEMENTATION.zh-CN.md) for a detailed code walkthrough.
