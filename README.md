<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Zephyr Build Lens

Inspect what complex Zephyr macros actually produce in a selected build.

Build Lens connects source selections to compiler preprocessing, the built Devicetree, and linked
ELF/DWARF objects. It helps review macro-heavy drivers and code produced by coding agents.
No language model is used to evaluate constants.

```mermaid
flowchart LR
  A[Source selection] --> B[Selected build and snapshot]
  B --> C[Compiler expansion]
  B --> D[Built DTS and ELF / DWARF]
  C --> E[Devices, declarations and references]
  D --> E
  E --> F[VS Code Hover and Details]
```

## What it shows

- Generated declarations in compiler emission order, including initialization functions.
- Device, config, data and API objects, typed fields and actual linked references.
- Built DTS containment, labels, paths, properties and non-instantiated nodes.
- Build/application identity, snapshot freshness, explicit review scope and available field changes.

`data` values are image initializers, not live target memory. Current preprocessed function bodies
remain distinct from saved ELF evidence. Missing baselines, stale snapshots, unsupported layouts
and candidate associations remain visible.

## Use the VS Code extension

1. Obtain the universal VSIX from the maintainer or **Actions → Test packages → Artifacts**.
   Every branch push and PR builds a package after tests pass; see [packaging and release](docs/releasing.md).
2. Install it with **Extensions → Install from VSIX**, then reload the target VS Code window.
3. Select a Python 3.12+ interpreter with `pyelftools` and `west` available.
4. Choose an existing snapshot, or enable Build Integration for the matching west workspace.
5. Hover a macro name on its `#define` line, or use **Inspect Built Output**. Use **Details** for
   the full device/reference tree. DTS nodes also support explicit inspection.

To open Details directly from **Inspect Built Output**, set
`devicePreview.inspect.presentation` to `details`. Set `devicePreview.hover.enabled` to `false`
if you also want to disable automatic Build Lens hovers. The default manual mode remains `hover`.

Windows, Linux and macOS use the same VSIX. The optional native Quick Look surface requires local
macOS 13+; portable Hover and Details remain the primary entry points. Web VS Code is unsupported.
See [platform requirements](extensions/vscode/PLATFORMS.md) and the
[extension guide](extensions/vscode/README.md). The public Publisher and repository identity are
not configured yet; the development package uses `build-lens-local`.

A usable build needs linked `zephyr/zephyr.elf` with DWARF, `compile_commands.json`, generated DTS
metadata, matching Zephyr sources and a compatible direct GCC/Clang toolchain. Stripped/LTO images
and some object layouts may not be supported.

## Install the standalone CLI from this checkout

Create a Python 3.12+ virtual environment, activate it, then run:

```sh
python -m pip install .
zephyr-build-lens --version
zephyr-build-lens --help
```

From any directory, import an existing build with an explicit review scope:

```sh
zephyr-build-lens extract --build-dir /path/to/build \
  --scope uncommitted --output /path/to/new-report-directory
```

Extraction reads existing outputs and does not rebuild. An old build without a matching successful
build receipt is shown as source-unverified. Import an existing baseline with `--baseline`; a
missing baseline is reported explicitly.

To create snapshots during future normal builds:

```sh
zephyr-build-lens-integration enable --source /path/to/zephyr --workspace /path/to/west-workspace
west build -b <board> <application>
```

Enable preserves other configured CMake module arguments. Connecting an existing build with
`--build-dir` performs CMake-only reconfiguration; the next normal build creates the snapshot.
The workspace-local runtime survives editor/extension upgrades. See
[build integration](docs/zh-CN/BUILD-INTEGRATION.zh-CN.md) and [CLI reference](docs/reference/cli.rst).

## Develop and package

```sh
python -m pip install -e '.[dev]'
npm ci
python tools/test.py --portable
```

The full suite additionally needs a compiler producing ELF and a Zephyr checkout:

```sh
python tools/test.py --compiler /path/to/arm-zephyr-eabi-gcc --zephyr /path/to/zephyr
```

On macOS with Xcode command-line tools, build the optional dual-architecture helper and universal
VSIX from source in one command:

```sh
python tools/package_extension.py --development --output dist/extension
```

Windows/Linux packagers can pass a previously built universal helper via `--native-helper`.
Python interpreters, Zephyr, SDKs, west and pyelftools are external prerequisites, not bundled.
See [CONTRIBUTING](CONTRIBUTING.md), [architecture](docs/architecture.md) and
[release instructions](docs/releasing.md).

## Documentation

- [Directory responsibilities and interfaces](docs/architecture.md)
- [Development and test workflow](CONTRIBUTING.md)
- [Release and Marketplace preparation](docs/releasing.md)
- [中文使用与实现指南](docs/zh-CN/GUIDE.zh-CN.md)
- [面向 Python 开发者的 JavaScript 阅读指南](docs/zh-CN/JAVASCRIPT.zh-CN.md)
- [Detailed implementation](docs/zh-CN/IMPLEMENTATION.zh-CN.md)
- [Validation record and remaining limits](docs/validation.md)
- [Changelog](CHANGELOG.md)

## License and attribution

Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>. Apache-2.0; see [LICENSE](LICENSE) and
[third-party notices](THIRD_PARTY_NOTICES.md). Build Lens is an independent project and does not
claim endorsement by the Zephyr Project, Microsoft, NXP, or any coding-agent vendor.
