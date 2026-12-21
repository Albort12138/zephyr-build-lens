<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Changelog

## 26.1.1

- Read a macro invocation and its saved ELF fields together in Details. Switch between formatted
  C and the original expansion in place. The source and build status stays under the title.
- Inspect final DTS assignments next to their source links. Browse C objects by role and follow
  grouped device dependencies from the editor, floating inspector or macOS Quick Look.
- Open Details from the top of a native hover. Filter builds by board, application or path.
  English and Simplified Chinese share the same layouts, including narrow editor groups.

## 26.1.0

- Read current-source macro expansions as indented C in Details. Use Compiler evidence →
  Full expansion to copy the original token text.
- Inspect direct, injected and supported device dependencies in Hover and Details. Follow
  linked handles to device objects and DTS nodes, and compare generated arrays with the ELF.
- Resolve duplicate dependency array descriptions against the final linked symbol size.
  Keep generated source freshness separate from the automatic build receipt.

## 26.0.1

- Allow Inspect Build Output to open Details directly with `devicePreview.inspect.presentation`;
  keep automatic Hover and the Details window selection independently configurable.
- Recover cancelled manual Hover delivery once when the same active editor, selection and source
  remain valid, and report query completion separately from provider delivery in diagnostics.

## 26.0.0 — Initial Release

- Inspect compiler-generated declarations and actual linked device/config/data/API values.
- Navigate built Devicetree containment and typed C references in Hover and Details.
- Record explicit review/build/source identities, snapshot staleness and missing baselines.
- Create snapshots through an external Zephyr build module after successful ELF targets.
- Support portable VS Code presentation and an optional macOS native view in one universal VSIX.
- Use provider documents for embedded-diff Hover and retain that context for Details.
- Preserve Windows drive-letter identity in discovery and compilation database matching.
- Provide an installable Python package, standalone CLI, separated source/tests and reproducible
  source-based extension packaging.

- Preserve multiple anonymous struct/union members and select repeated macro definitions by source position.
- Encode nonfinite ELF floats as `nan`/`inf`/`-inf` strings with their original type and raw bytes.
- Keep unsaved editor changes and latest build attempts visible through Details verification.
- Update packaged development commands for the standalone directory layout.
- Build downloadable test packages after push/PR checks; prepare tagged OIDC publication with
  source manifests, payload verification and distribution checksums.

Native Windows Agents Changes mouse/right-click interaction remains a platform validation item.
