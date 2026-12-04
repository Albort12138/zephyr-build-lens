<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Zephyr Build Lens 代码学习入口

适用：插件 26.0.0、Python 核心 26.0.0、快照 schema `zephyr-device-preview/1`。
本文按实际源码组织，面向会 Python、尚未学习 JavaScript 的读者。
代码中的英文注释说明职责、数据与限制；中文文档解释语法和完整调用过程。

## 1. 先建立整体认识

这个项目把“实际 build 生成的对象”带回源码 review。主流程是：

```text
Agent 修改 Zephyr 源码
    ↓
普通 west build
    ↓
外置 CMake 模块记录输入，再在最终 ELF 依赖完成后提取
    ↓
不可变 snapshot + review 范围 + 工作区索引
    ↓
VS Code 的 Changes 修改侧选中宏 / DTS node
    ↓
JavaScript 收集选区 → Python 查询 → JSON → 原生 Hover
```

Python 负责事实：ELF 字节、DWARF 类型、DTS、Git 范围、输入哈希、宏预处理证据。
JavaScript 负责编辑器交互：命令、选择、提示、调用 Python、Hover、详情页面。
CMake 负责何时运行记录/提取。Swift 只负责可选的本地 macOS 小窗。
项目没有用 LLM 推断 config 常量，也没有在 Hover 时重新 build。

```mermaid
flowchart LR
  B[west build] --> C[CMake 外置模块]
  C --> P[Python 提取与证据]
  P --> S[快照与索引]
  U[编辑器选区] --> J[Node 扩展宿主]
  S --> J
  J --> Q[Python selection 查询]
  Q --> J
  J --> H[原生 Markdown Hover]
  J --> W[可选 Webview 详情]
```

插件显示名为 Zephyr Build Lens，测试版本统一为 26.0.0，安装 ID 为
`build-lens-local.zephyr-build-lens`。替换早期测试包时先卸载
`device-preview-local.zephyr-device-preview`，再安装新包并按需重新选择 snapshot。
源码包名为 `zephyr_build_lens`；快照 schema `zephyr-device-preview/1` 以及
`devicePreview.*` 命令和配置键保留兼容性，不属于产品显示名称。

## 2. 四份文档怎么读

| 阅读顺序 | 文档 | 读完能回答什么 |
|---|---|---|
| 1 | [Python 开发者的 JavaScript 导读](JAVASCRIPT.zh-CN.md) | `=>`、`{x}`、`...`、`?.`、Promise、回调是什么意思？ |
| 2 | [实现原理与调用链](IMPLEMENTATION.zh-CN.md) | 一次构建和一次选区查询具体经过哪些函数？值和关联分别从哪里来？ |
| 3 | [插件生成、调试与打包](PACKAGING.zh-CN.md) | 为什么没有 npm run build？如何生成并检查 VSIX？ |
| 按需 | [构建集成使用与撤销](BUILD-INTEGRATION.zh-CN.md) | 如何接入实际 west workspace？修改了哪些文件？ |

已有的 [GUIDE](GUIDE.zh-CN.md)、[WORKFLOW](WORKFLOW.zh-CN.md) 提供更早的设计、操作与工作流背景。
学习当前实现优先以上述源码导读为准，不要把旧验证记录里的版本和测试数量当成当前结果。

## 3. 第一次读代码的路线

### 第一步：从熟悉的 Python 入口开始

打开 [cli.py](../../src/zephyr_build_lens/cli.py)，只看 `main()` 的参数定义和分发，暂不展开所有解析细节。
识别 `extract`、`selection`、`verify`、`record-build`、`serve` 五种动作。
然后看 `extract()`：它把独立证据放进同一份 snapshot，而不是一边猜源码一边填结果。

接着读 [evidence.py](../../src/zephyr_build_lens/evidence.py) 的 `review_range()`、`verify()`，理解“比较谁”和“结果是否过期”。
`review.baseline` 是 Git 比较端点，`comparison` 的 baseline 是另一份构建快照，两者不能混同。

### 第二步：只读很少的 JS，走通一次请求

按顺序打开：

1. [package.json](../../extensions/vscode/package.json)：`main`、命令贡献、右键菜单、配置项。
2. [extension.js](../../extensions/vscode/src/extension.js)：找到 `activate()`，看它怎样装配 query 和 Hover。
3. [query.js](../../extensions/vscode/src/query.js)：看从文档、选区、快照到 Python argv 的转换。
4. [hover.js](../../extensions/vscode/src/hover.js)：看显式 Inspect 与自动 Hover 如何共用 query。
5. [hover-content.js](../../extensions/vscode/src/hover-content.js)：看模型怎样变成 Markdown。

不要从 `panel.js` 的 DOM 渲染细节开始。正常 Hover 不需要创建 Webview，先读页面脚本会绕远路。

### 第三步：理解编译器已经提供了哪些事实

读 [elf.py](../../src/zephyr_build_lens/elf.py) 的 `Image.__init__()` → `extract()` → `decode()` → `pointer()`。
再读 [model.py](../../src/zephyr_build_lens/model.py) 的 `tree_nodes()`、`join_devices()`、`associations()`。
此时可以解释 config 字段、API 函数指针、DTS node 身份为什么来自不同的数据来源。

### 第四步：理解复杂宏如何关联

读 [selection.py](../../src/zephyr_build_lens/selection.py) 的 `preprocess_command()` 和 `query_selection()`，
再进 [macro_trace.py](../../src/zephyr_build_lens/macro_trace.py) 看 `instrument()`、`trace_expansions()`。
核心检查是移除标记后的 token 必须与未插桩版本完全一致，不是字符串长得像就算关联成功。

### 第五步：理解自动构建集成

先读 [build-integration.js](../../extensions/vscode/src/build-integration.js) 的 `manage()`：它只是交互适配。
再读 [build-directory.js](../../extensions/vscode/src/build-directory.js)：核对真实缓存，报告中的 build 只是待选择的候选。
接着读 [build_integration.py](../../src/zephyr_build_lens/build_integration.py) 的 `register()`、`capture()`、`snapshot()`。
最后读 [模块 CMakeLists](../../src/zephyr_build_lens/zephyr/CMakeLists.txt)，把它们放回构建图。

### 第六步：详情、小窗和发布

`render.js` → `panel.js` → `structure.js` / `topology.js` 解释完整详情视图。
`quicklook.js` → `native/macos/Preview.swift` 是可选的小窗适配，放最后读。
`tools/package_extension.py` 和 `native/macos/build.py` 解释实际交付文件如何产生。

## 4. 文件职责速查

| 文件 | 输入 | 输出 / 责任 |
|---|---|---|
| `cli.py` | 命令行参数 | 调度 Python 功能、JSON 协议、独立报告 |
| `elf.py` | 带符号/DWARF 的最终 ELF | 设备根对象、typed object graph、未解析信息 |
| `evidence.py` | Git、构建依赖、文件 | 范围、内容身份、freshness、构建元数据 |
| `model.py` | ELF graph、built DTS、review | 设备身份、关联依据、语义字段比较 |
| `selection.py` | 快照、宏选区、编译命令 | 宏调用、声明顺序、对象和字段关联 |
| `macro_trace.py` | GCC 预处理流 | 经 token 校验的调用/片段范围 |
| `dts_preview.py` | DTS 选区和保存节点 | 最终子树与 C 对象关联 |
| `build_commands.py` | 编译数据库、response/dep 文件 | 跨平台 argv 和依赖路径 |
| `build_integration.py` | 工作区/构建路径、构建图动作 | 登记、receipt、快照和索引 |
| `extensions/vscode/src/extension.js` | VS Code context / 编辑器事件 | 命令装配、详情生命周期、导航与刷新 |
| `extensions/vscode/src/query.js` | document、selection、选项 | 校验后的 selection model |
| `extensions/vscode/src/hover.js` | Hover 请求 / Inspect 命令 | 原生 Hover、短期 token、内容失效 |
| `extensions/vscode/src/hover-content.js` | selection model | Markdown |
| `extensions/vscode/src/runtime.js` | 用户 Python / 构建记录 | 可用解释器或明确诊断 |
| `extensions/vscode/src/build-integration.js` | 用户路径选择 | 后端调用与本 VS Code 工作区路由状态 |
| `extensions/vscode/src/build-directory.js` | 已选目录、源码根 | 缓存验证、报告引用的候选 build；不写配置 |
| `extensions/vscode/src/render.js` | model、nonce | 独立的 Webview HTML |
| `extensions/vscode/src/panel.js` | 注入的 model、宿主消息 | DOM、树、详情、高亮、页面事件 |
| `extensions/vscode/src/structure.js` | typed graph | 保留指针关系的有界文本树 |
| `extensions/vscode/src/topology.js` | 设备/node 列表 | DTS 包含树及相关节点上下文 |
| `extensions/vscode/src/l10n.js` | VS Code locale | 产品文本翻译，不改源码符号 |
| `extensions/vscode/src/quicklook.js` | panel 操作 | 可选 macOS helper 的 JSON-lines 适配 |
| `tools/package_extension.py` | 源码、helper、vsce | universal VSIX |

## 5. 学习时随手回答的五个问题

1. 此处的值来自保存的 ELF，还是当前源码预处理？
2. 此处的 node 关系来自 DTS 包含，还是 C 对象指针？
3. 此处的函数是在注册回调，还是正在执行？
4. `await` 期间用户修改源码，哪个检查会发现？
5. 此处写入的状态属于 VS Code 窗口、west workspace，还是某一个 build？

能清楚回答这五个问题，比先记住所有 JS 写法更有用。

## 6. 实践与调试的边界

先运行 Node/Python 单元测试，再用已有快照调用 selection/verify，不必从完整 Zephyr 构建开始。
构建试验使用独立输出目录。不要为查看基线 reset/stash 工作区，也不要直接修改已发布的 snapshot。

本次学习注释保留英文，遵循代码文件的现有风格；中文解释集中在文档。
注释不会改变算法，但核心 `implementation_sha256` 按源码字节计算，注释变化也会改变该哈希。
已经安装的 VSIX 和复制到 `.west/build-lens/runtime` 的旧代码不会随着源码注释自动更新。
