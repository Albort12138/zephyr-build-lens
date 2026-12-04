<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Third-party notices

Build Lens source and original icon artwork are Apache-2.0, with ownership stated in COPYRIGHT.
Retain applicable notices when importing or modifying third-party code.

| External prerequisite | Use | Distribution |
| --- | --- | --- |
| pyelftools | ELF and DWARF decoding | Installed separately; project metadata reports public-domain licensing |
| west | Workspace and local build configuration | Installed separately; Apache-2.0 |
| Zephyr python-devicetree | Parse the selected build's DTS | Loaded from that build's Zephyr checkout; not vendored |
| GCC/Clang and Zephyr SDK | Preprocessing and fixture compilation | External toolchain; not bundled |
| VS Code | Extension host and UI | Installed separately; Microsoft distribution terms apply |
| @vscode/vsce | Development-only VSIX packaging | npm dependency; not bundled in the VSIX |

The macOS helper uses system AppKit/WebKit frameworks, not copied framework implementations.
See [icon provenance](extensions/vscode/assets/README.md). Referenced product names and the Zephyr
color palette do not imply endorsement or transfer of trademark rights.
