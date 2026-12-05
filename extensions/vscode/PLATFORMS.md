<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# One universal installer

Release 26.0.1 uses **one file**, `zephyr-build-lens-26.0.1-universal.vsix`, for desktop VS Code on
Windows, Linux and macOS. Install it through **Extensions: Install from VSIX**. No platform-specific
download, native rebuild or separate macOS extension is required. It is a desktop extension using
local processes; VS Code for the Web is outside this platform contract.

## Shared features

- Source-adjacent native Hover for macro output, actual config/data/API and evidence state.
- Saved DTS hierarchy and typed C object references, with source selection tracking in full details.
- Explicit snapshot/Python choice, exact hex values, baseline information and staleness checks.
- Full details use VS Code Webviews. `auto` chooses a floating window when the host exposes the
  documented command, otherwise an adjacent editor. Explicit `floating` reports an unsupported
  host; explicit `editor` always chooses the editor surface.
- English default/fallback and Simplified Chinese selected from VS Code's display language.

The extension identity and `devicePreview.*` settings remain compatible with previous versions.
Installing the universal VSIX upgrades the same extension. The core version is 26.0.1; saved snapshot
schema is unchanged. Old snapshots keep their original evidence and version information.

## Optional macOS feature in the same package

Set `devicePreview.presentation` to `quickLook` to open full details in the local AppKit/WebKit
panel on macOS 13 or newer. The bundled helper is a universal Mach-O containing arm64 and x86_64,
with executable permission and an ad-hoc signature. It is loaded only for explicit Quick Look.
It is not notarized. Windows/Linux use the shared VS Code surfaces and never launch it.
Local Quick Look is rejected in remote extension hosts. Returning to `auto` restores shared
presentation. This setting affects full details; the normal Inspect Build Output command stays in
the source Hover. Keep open focuses that Hover and is not a permanent pin.

## Prerequisites on each host

1. Desktop VS Code, Python 3.12+ and pyelftools. Prefer the interpreter used by the Zephyr build.
   On Windows it is commonly `<venv>\Scripts\python.exe`; on Linux/macOS `<venv>/bin/python`.
   Choose Python Interpreter accepts its absolute path. Discovery also tries `python` when
   versioned/POSIX-style executable names are absent.
2. A Zephyr build with ELF/DWARF, final DTS and compile_commands.json, plus its matching sources.
   Native firmware toolchain and Ninja must be available to the extension process.
3. A direct GCC-compatible preprocessing context. Windows `.exe` names, C-runtime command quoting,
   escaped line markers, GCC response files and Make/Ninja dependency path escapes are supported.
   Shell/compiler wrappers and unsupported compiler constructs still require a direct context;
   this release does not add general MSVC firmware or arbitrary shell execution support.

Snapshot paths identify the originating machine/build. Copying a snapshot from macOS to Windows
does not remap sources, toolchain, modules or build metadata. Generate/select a snapshot in the
same execution environment as the sources used for interactive macro queries. Moving the snapshot
alone cannot retroactively establish build/source identity.

## Validation scope for this release

The release report records the commands and results. Distinguish these layers:

| Layer | Available evidence |
| --- | --- |
| Python core | Real ELF/DWARF fixture compilation, macro trace/token checks, response-file safety, DTS and evidence tests on macOS |
| Windows command/path compatibility | Executable-name, quoting, drive letters, escaped paths and input-hash regression fixtures executed on macOS |
| UI platform routing | Tests simulate darwin/linux/win32, automatic fallback and rejection of the local macOS feature elsewhere |
| VSIX | Official vsce packaging without a target; manifest and payload/permissions checked; isolated macOS installation |
| Optional helper | Both architecture slices checked; local Apple Silicon launch/protocol checked outside the execution sandbox |
| Windows/Linux native end-to-end | Pending; simulated platform branches are not native host proof |
| Intel macOS execution | Pending; universal binary slice inspection is not execution proof |
| WSL/SSH/containers | Remote contexts need separate validation; local Quick Look remains unavailable |

Native acceptance should install this exact VSIX, build a real Zephyr application on that host,
record/extract/verify, select a macro and a DTS node, open full details, then edit source and confirm
stale evidence. Include paths with spaces and non-ASCII characters, response files, and a failed
build retaining the previous successful snapshot. A firmware build is not a board runtime test.

## Release packaging

The release builder runs `native/build.py --arch universal` on macOS, then `package.py` with that
signed helper and the installed official `@vscode/vsce` CLI script. A prebuilt universal helper can
be supplied to the packager on another build host. The packager creates one VSIX, bundles the
current Python core, and rejects a restricted manifest, missing architectures or lost executable
permission. It does not install or publish the extension.

The native binary is included in the universal VSIX as an optional resource; its presence does not
select a platform or trigger it on installation. OS selection happens only when the explicit
Quick Look presentation is requested.
