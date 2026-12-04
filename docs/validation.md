<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Validation of the standalone 26.0.0 layout

Recorded on December 3, 2026. This records local evidence, not a claim that every supported
platform or Zephyr driver has been validated.

| Check | Result |
| --- | --- |
| Original source baseline | 63 Python and 102 JavaScript tests passed |
| Full standalone suite | 64 Python and 102 JavaScript tests passed |
| Portable subset | 34 Python and all 102 JavaScript tests passed |
| Python lint | Ruff configured checks passed |
| Clean public source license metadata | REUSE 3.3 compliant; all inspected source files covered |
| Python distribution | Wheel and source archive built; report and CMake resources present |
| Wheel in a new environment, outside checkout | Console CLI and package imports worked |
| Real Arm-linked fixture via installed wheel | 2 devices, 1 invocation, token check true; expected config and function references present |
| Existing FRDM-RW612 blinky build via installed wheel | `GPIO_MCUX_LPC`: 2 devices, 2 invocations, token match true; snapshot unchanged since extraction; no rebuild |
| HTML from the installed wheel | Report template loaded and rendered |
| Workspace runtime from installed wheel | Package resources copied and direct CLI worked without source search paths |
| Native helper | Built from Swift source for arm64 and x86_64, combined and ad-hoc signed |
| VSIX | Universal package assembled; version, resource layout and executable permission checked |
| Installed VSIX in macOS VS Code 1.147.0 | Public multi-file diff HoverProvider query and retained Details passed |
| Public package preflight | Local Publisher/missing repository rejected before output |
| Markdown documentation | Local file links resolved |

The source baseline used pyelftools 0.32. A separate fresh Python 3.12.9 environment installed
pyelftools 0.33 and west 1.5.0 and passed the full standalone suite. Local JavaScript tests used
Node.js 25.2.1. CI declares Node.js 22 and Python 3.12 on Windows/Linux/macOS; remote jobs have not
run because the public repository does not exist yet.

The runtime-copy regression removes PYTHONPATH and starts both CLI scripts outside the source
directory. It compares the runtime payload with the package payload and verifies the report and
Zephyr module resources. This checks deployment behavior, not just import statement spelling.

## Evidence limits

- The linked fixture is synthetic C compiled into a real Arm ELF. It is not RT2660 board execution.
- Windows path semantics and missing/unrelated TextEditor cases are regression-test fixtures.
  Windows 1.149.0 Agents Changes mouse/right-click behavior still needs native validation.
- Public HoverProvider results and opening Details do not establish visible physical pointer
  retention. Screen capture was unavailable; no visual mouse-interaction assertion is made.
- This layout change does not extend support for stripped/LTO images, unknown layouts or other
  previously unsupported parser cases.
- Global source/build/review freshness checks remain active; old successful GUI evidence does not
  validate a later source change or another host.

The source repository has no configured remote or public Publisher. No commit, push, GitHub Release
or Marketplace publication was performed as part of the standalone layout validation.


## Release automation checks — December 4, 2026

The local release-automation change preserves the December 3 parser/editor fixes. A full run passed
74 Python tests and 104 JavaScript tests using Python 3.12.9, Node.js 25.2.1, pyelftools 0.33 and
Arm GCC. The seven added distribution CLI tests exercise public identity/tag/version checks,
clean-source requirements, exact source ZIP contents, changed payload rejection, tamper detection,
unlisted files and dirty-development recording. Ruff checks and actionlint 1.7.11 passed.

The locked vsce 4.1.1 successfully assembled a universal VSIX with the macOS helper. Its installed
CLI advertises `publish --oidc`. Python wheel/sdist builds and a local tagged release rehearsal
verified exact core/adapter payloads, source manifest and checksums. The rehearsal uses a disposable
Git repository and fixture public identity; it neither registers nor publishes that identity.

Configured CI declares Python 3.12 / Node.js 22 across the three operating systems. This local run
used the installed Node.js 25; it did not execute remote Actions, exchange an OIDC token, publish a
Marketplace version, repeat native GUI testing, or perform a new firmware build or board run.
