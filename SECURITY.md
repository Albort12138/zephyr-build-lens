<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Security

Build Lens executes the compiler command selected from the build database and can run west/CMake
when build integration is explicitly enabled. Use it only with trusted source/build metadata.
The extension is disabled for untrusted and virtual workspaces. Snapshot inspection is local;
core field values do not require an AI service.

Snapshots and diagnostic logs can include absolute paths, source locations and device configuration.
Review them before attaching them to a public issue. Use a minimal public fixture for reports.

For a security issue, contact Albort Xue at albort.yao.xue@gmail.com with the version, affected
entry point and a minimal reproducer. Avoid posting private build content or credentials.
