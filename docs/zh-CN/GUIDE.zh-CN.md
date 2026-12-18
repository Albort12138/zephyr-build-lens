<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Zephyr Build Lens 第一版实现 Guide

目录与版本更新：2026-12-18。示例验证记录保留各自的原始范围和日期。对应独立源码中的 VS Code 插件 26.1.0、Python 核心 26.1.0、
快照格式 `zephyr-device-preview/1`。三者独立版本化；旧快照保留生成它的工具版本。

本文解释当前实现。构建接入命令、skill 插入位置和后续接口建议见
[工作流 Guide](WORKFLOW.zh-CN.md)。标为“建议”的内容尚未自动接入。

## 26.1.0 阅读入口

- 在 Details 的宏视图中展开「当前源码的编译器展开」，逐行查看函数、声明与嵌套初始化器。
  如需复制原始 token 文本，在「编译器证据」中找到对应源码行并展开「完整展开」。
- 启用 `CONFIG_DEVICE_DEPS` 时，可从设备结构的 `deps` 查看直接依赖、注入依赖和受支持设备。
  点击 DTS 路径或设备符号查看对应目标。数值是链接后的 handle，与 DTS ordinal 分开显示。
  生成的 `device_deps.c` 和 ELF 数组一致时可核对声明。动态依赖仅反映镜像初值。

## 1. 第一版解决什么问题

```text
Agent 修改 Zephyr → 执行构建 → 提取快照及改动关联
                 → 用户阅读 Changes → 在源码旁查看实际生成内容
```

阅读多层宏和分散的 DTS 声明时，最需要回答的是：在选定 board、application、
overlay 和 Kconfig 下，究竟生成了哪些实例？这些实例的 config、data、API 是什么？
所看的结果来自哪一次构建？

Build Lens 把三个问题分别处理：

| 问题 | 使用的证据 | 当前边界 |
| --- | --- | --- |
| 选中的宏实际展开了什么 | 所选 build 的编译参数和 GCC 预处理结果 | 查询使用当前已保存源码；历史快照需要单独判断一致性 |
| 最终对象的类型和字段值是什么 | 链接后的 ELF 字节、符号和 DWARF | data 是镜像初始化值；函数体展示不等于历史反汇编 |
| 对象对应哪个硬件节点 | 所选 build 的最终 DTS、EDT 和设备 ordinal | DTS 包含关系、C 指针引用、改动关联分别保存 |

主交互为源码旁的原生 Hover；完整详情用于多实例、完整字段和证据检查。
独立 CLI、JSON 和 HTML 报告保留，供自动化及导出使用。

## 2. 从源码到预览的完整链路

```mermaid
flowchart TD
    S[Zephyr 源码、模块、配置] --> B[实际 CMake / west 构建]
    R[构建前后观察 record-build] -. 回执 .-> X
    B --> E[zephyr.elf 与 DWARF]
    B --> D[最终 DTS / EDT / 生成头文件]
    B --> C[CMakeCache / .config / 编译命令 / 依赖库]
    E --> X[extract：解析、设备关联、身份记录]
    D --> X
    C --> X
    G[明确的 Git / patch review 范围] --> X
    X --> J[版本化 snapshot.json]
    X --> A[关联信息与导出报告]
    J --> Q[selection：所选源码的查询模型]
    U[当前源码选择] --> P[GCC 预处理与 token 校验]
    C --> P
    P --> Q
    Q --> H[VS Code Hover / 完整详情]
    Q --> O[独立 CLI 或未来其他宿主]
```

`extract` 读已有产物，不调用编译器构建固件。`selection` 为追踪宏调用预处理器，
但不生成目标文件、不链接、不改写 build 输出。源文件保存事件只使关联失效，
不会触发自动构建。

核心职责见：

| 文件 | 职责 |
| --- | --- |
| [cli.py](../../src/zephyr_build_lens/cli.py) | 命令入口、构建回执、提取、导出、状态检查 |
| [evidence.py](../../src/zephyr_build_lens/evidence.py) | review 范围、内容哈希、输入清单、源码身份、过期检查 |
| [elf.py](../../src/zephyr_build_lens/elf.py) | ELF/DWARF 类型解码、对象与函数引用 |
| [model.py](../../src/zephyr_build_lens/model.py) | DTS/设备连接、文件关联、基线字段比较 |
| [build_commands.py](../../src/zephyr_build_lens/build_commands.py) | 跨平台 argv、response file 和 Make/Ninja 依赖路径解析 |
| [macro_trace.py](../../src/zephyr_build_lens/macro_trace.py) | 编译器宏追踪、展开顺序和源码片段对应 |
| [selection.py](../../src/zephyr_build_lens/selection.py) | 宏选择查询、展开结果与保存对象的连接 |
| [dts_preview.py](../../src/zephyr_build_lens/dts_preview.py) | 源码 DTS 选择与最终节点查询 |
| [report.py](../../src/zephyr_build_lens/report.py) | 数值表示、HTML 和原始证据展示 |
| [extensions/vscode/src/query.js](../../extensions/vscode/src/query.js) | 快照/Python 选择、文档一致性检查、核心调用 |
| [extensions/vscode/src/hover.js](../../extensions/vscode/src/hover.js) | 原生 Hover provider、显式查看和保持打开 |
| [extensions/vscode/src/structure.js](../../extensions/vscode/src/structure.js) | DTS 轮廓和独立的 C 对象树 |
| [extensions/vscode/src/extension.js](../../extensions/vscode/src/extension.js) | 命令注册、详情宿主、选区及状态消息 |

## 3. 最终 config/data 为什么可信

### 3.1 类型来自 DWARF，值来自 ELF

核心根据 ELF 中的设备符号查找设备对象，用 DWARF 获得成员类型、偏移、大小，
再按照目标字节序读取对应的字节。结构体、数组、枚举、指针和标量递归解码。
`void *config` 等缺少直接类型的信息，通过同一地址上的 DWARF 变量尝试恢复。
函数指针保留符号名和构建记录的源码位置。

因此 `.irq = DT_INST_IRQN(inst)`、多层拼接宏和常量表达式的最终数值由构建决定；
预览不需要自行实现一遍 C 常量求值，也不让 LLM 计算寄存器地址。

原始数字、地址、类型和字节仍保存在 JSON 中。UI 的十六进制格式属于展示层。
例如 32 位有符号的 `-1` 可以显示为 `0xffffffff` 并附有符号解释；
这保留了位模式和类型语义。行号、时间和浮点值不强制转换成十六进制。

### 3.2 data 和函数的解释边界

`data` 展示 ELF 中的初始内容，不能说明设备运行后的状态。需要运行值时，应由
调试器读取 RAM，并另行记录目标板、固件和采样时间。

宏展开中的 `pmu_powercon_parent_init_0` 可以作为生成的函数展示。它的当前展开体、
ELF 中是否保留了函数引用、DWARF 记录的位置是不同证据。编译优化可能内联或去掉
函数，不能因为没有独立符号就断言它没有参与代码生成。

### 3.3 解析失败如何体现

不兼容的指针类型、重复局部符号、缺失调试类型和不支持的表达式会保留未解析信息。
union 展示重叠解释，不推断哪个成员当前有效。核心有明确的资源限制：
数组最多 256 项、内联嵌套最多 16 层、对象图最多 4096 个对象；截断需要可见。
位域、部分 DWARF location expression、stripped ELF、LTO 或 hashed device identifier
可能限制结果。Hover 还有更小的展示上限，完整详情承载其余已解析内容。

## 4. tricky 宏是怎样被追踪的

### 4.1 使用构建参数，而不是通用宏展开器

查询从选定 build 的 `compile_commands.json` 找到 translation unit，保留其 include、
define 和编译器条件，转成预处理命令。头文件本身没有唯一的编译上下文，
需要显式选择一个实际参与构建的 translation unit。

当前实现主要使用 GCC 的 directives-only 两阶段预处理：

1. 取得普通预处理的 token 基准，以及保留宏定义的 directives-only 流。
2. 在临时流中给选中的活动宏注入唯一开始、结束标记及可选的源码片段标记。
3. 再执行预处理，获得每次调用的实参和对应输出。
4. 移除标记后，与普通预处理的完整 token 流比较。
5. 只有 token 一致时才接受追踪；细粒度片段失败时退回整体宏关联。

这个校验用于防止追踪标记改变宏语义。它不证明当前源码就是旧 ELF 的构建源码；
后者由构建回执和输入身份单独判断。条件指令中没有产生 C token 的使用、
变参宏、重复包含及不支持的编译器构造仍可能超出覆盖范围。

### 4.2 不同宏需要不同结果模型

| 宏角色 | 预览的合理内容 |
| --- | --- |
| 实例声明宏 | 每次调用产生的函数、数组、config、data、device，保留发射顺序 |
| 表达式宏 | 实参、展开表达式、可确认的初始化位置，以及已保存对象的实际字段 |
| 条件或断言宏 | 条件/断言输出，或明确说明没有可追踪的 C 输出 |
| 共用 helper | 多个调用及其拥有者；不强行解释成一个 device |

`PMU_POWERCON_PARENT_DEFINE(inst)` 可以同时生成 init 函数、children 数组、parent config、
parent device，再间接生成多个 regulator。以 device 为唯一结果会遗漏它前面的内容。
`PMU_POWERCON_PWM` 之类表达式 helper 则可能只进入已有对象的初始化式，
应展示该位置及字段证据，而不是凭宏名创造一个 device。

### 4.3 选区高亮的依据

完整详情接收当前源文件的行选择，匹配已校验的宏片段和声明区间，再滚动并高亮。
选区变化不重新执行编译或预处理；源码一旦修改，旧映射失效。
原生 Hover 用宿主 Markdown 展示紧凑结构，不能直接套用详情 Webview 的 CSS 动画。
行到宏片段的对应也不能自动提升为“这一行导致这个 ELF 字段发生变化”。

## 5. 分散的 DTS 如何变成结构化视图

解析使用该 build 已生成的最终 DTS 和 EDT，而不是把当前正在编辑的某一个 `.dtsi`
当作整棵设备树。通过节点路径、labels、生成头文件的 ordinal 等信息，把最终节点
连接到 `__device_dts_ord_N` 设备对象。

源码节点选择只负责定位保存树中的节点。属性值和最终赋值位置来自最终构建树，
包含可用的预处理行标记；不会还原所有被覆盖或删除的历史声明。
宏生成的节点名、歧义 label 等需要显式指定最终节点。

必须区分三种关系：

```text
DTS 包含关系： /soc/powercon → dcdc、ldo 等 child node
C 对象引用：   device → config → descriptor / children / parent
Review 关联：  修改文件 → 候选设备及关联证据
```

`supply`、clock、pinctrl 或 C parent 指针是引用边，不因此成为 DTS children。
UI 用 DTS 树帮助找硬件位置，再用 C 对象树展开 device/config/data/API 和成员。
并不是每个 DTS 节点都有一份“对应 C 结构体”；实际 C 对象依赖驱动和本次配置。

禁用节点仍可显示。`status = "okay"` 但 ELF 无对象与明确禁用是不同状态；
原因可能涉及非 device 节点、驱动未启用、父节点条件或链接裁剪，第一版不自动确诊。

## 6. 改动范围、关联与基线

### 6.1 Review 范围必须显式指定

| `--scope` | 实际比较语义 |
| --- | --- |
| `uncommitted` | HEAD 到工作树，包含 staged 和 untracked 文件 |
| `unstaged` | index 到工作树；记录 index 内容摘要 |
| `staged` | HEAD 到 index，另检查相关工作树文件是否与 index 一致 |
| `commit --target REV` | 该提交与第一父提交比较 |
| `branch --base REV [--target REV]` | merge-base 到 target，target 默认 HEAD |
| `patch --patch FILE [--base REV]` | 保存显式 patch 及可选的 Git 基线 |

patch 的反向应用检查只覆盖上下文匹配，不能证明整个工作树就是 patch 的 postimage。
staged/commit/branch 的工作树匹配也只检查涉及的文件，不是全树身份校验。

### 6.2 文件级关联和字段差异是两件事

当前改动关联以文件级证据为主：对象声明、实例化位置、引用函数、最终 DTS 位置等。
共享头文件或配置依赖变化可列出更广的设备候选；未被依赖元数据覆盖的文件会显示
覆盖不足。相关设备列表不是完整影响分析。

字段差异来自两个实际快照的语义字段比较。`--base` 指 Git 比较基线，
`--baseline` 指修改前的 `snapshot.json`，两者不能互相替代。
没有旧快照时状态为 `unavailable`，只显示当前保存结果。

比较会拒绝不同 schema 和不同 board；同 board 的其他配置差异仍需人工检查，
不能把差异自动归因到本次 patch。行为函数变化即使没有静态字段差异，
仍应保留函数关联；“字段未变”不代表行为未变或风险消失。

## 7. Snapshot 何时生成，保存了什么

时间上分为三个阶段：构建前后生成 receipt；构建成功后执行 `extract` 生成 snapshot；
阅读代码时执行 `selection` 生成临时查询结果。Hover 不创建一份新的构建快照。

每个输出目录必须是新的，包含：

```text
run/
├── snapshot.json       # 主模型、身份、设备、对象、关联和比较
├── associations.json   # review 范围和改动到设备的关联
├── review.patch        # 实际采用的 patch
├── report.md           # 可读摘要
└── index.html          # 独立导出视图
```

主要保存内容包括源码工作区、Git revision、观察到的模块仓库及状态、相关文件哈希、
board、application、部分工具链/CMake 配置、overlay、`.config` 哈希、ELF 哈希、
生成时间、工具版本与实现摘要、review 范围，以及可选构建回执。
模块清单依观察到的输入发现，不是完整冻结的 west lockfile。

`created_at` 是提取时间。receipt 的 started/finished 是被包装命令的时间。
ELF mtime 仅是文件系统元数据。旧快照缺少的构建时间不能用 mtime 补成确定事实。

## 8. 一致性与过期：分别读三个状态

| 状态维度 | 典型值 | 意义 |
| --- | --- | --- |
| 构建源码对应 | `recorded_success_observed_inputs_match` | 包装命令成功、已观察外部输入稳定，提取输入和 ELF 与回执匹配 |
| 构建源码对应 | `unverified_legacy_build` | 没有构建回执，不能追溯旧 ELF 的 dirty 源码 |
| 构建源码对应 | `receipt_source_mismatch` / `receipt_elf_mismatch` | 输入或 ELF 与回执不匹配 |
| 构建源码对应 | `previous_artifact_after_failed_build` | 失败命令之后留下的旧产物 |
| 提取后新鲜度 | `unchanged_since_extraction` / `stale` | 已记录输入、产物和适用的 review 范围是否后来变化 |
| Review 目标匹配 | `matches_observed_workspace` / `mismatch` / `unverified_patch` | review 目标与所检查工作树内容的关系 |

“提取后未变”不能升级为“构建时源码已验证”。只有 commit SHA 或时间戳也不够。
回执依赖构建前后的内容观察，仍不覆盖负向 include 查询、遗漏依赖、两次观察之间
发生又撤销的编辑，也不提供 hermetic build 或签名证明。调用者应包装真实构建命令。

`verify` 对内容哈希重新检查，源码移走/删除也会变为 stale；不等同于文件内容一定修改。
完整详情定期调用检查，Hover 在查询时检查并在相关编辑时失效；静态 HTML/Markdown
导出文件无法自行感知后续编辑。

2026-11-18 对现存 `regulator-final/snapshot.json` 实测：

| 项目 | 观察结果 |
| --- | --- |
| board | `mimxrt2660_evk/mimxrt2663/cm85` |
| 原始提取时间 | `2026-11-12T09:12:56.486852+00:00` |
| 原始工具版本 | 0.1.0，仍是 schema 1 |
| 已实例化设备 / 对象总数 | 21 / 104，指完整快照，不是某个宏的输出数 |
| ELF 哈希 | `402a359ad970d6a0930d0a0604321a4fddbb84a65d0b3032cbbe888726f48209` |
| 当前检查 | `verify` 退出 2，`stale`；ELF 未变，若干已观察源码路径与保存身份不匹配 |
| 证据状态 | `unverified_legacy_build`，无字段比较基线 |

该例证明可以读历史结果并发现源码偏离；不能代表已对当前修改重新构建。

## 9. VS Code 中实际发生了什么

1. 通过 Choose Build Snapshot 选择已有 JSON，Choose Python Interpreter 选择可用环境。
2. 在宏定义或 DTS 节点执行 Inspect Build Output；宏名也支持被动 Hover。
3. adapter 检查工作区信任、文件 URI、文档哈希、解释器和快照格式。
4. 调用 Python `selection`，拿到宿主无关的查询模型。
5. 原生 `HoverProvider` 展示紧凑结果；Open Build Details 打开完整详情。

手动 Inspect 的显示方式由 `devicePreview.inspect.presentation` 控制，默认 `hover` 保留源码旁卡片。
设为 `details` 时直接打开完整详情，查询结果不再等待原 Hover 请求交付。
如需完全关闭 Build Lens 自动悬停，只保留手动详情，可以配置：

```json
{
  "devicePreview.inspect.presentation": "details",
  "devicePreview.hover.enabled": false,
  "devicePreview.presentation": "auto"
}
```

三个设置职责不同：`inspect.presentation` 选择手动入口，`hover.enabled` 控制自动悬停，
`presentation` 选择详情窗口（`auto`、`floating`、`editor` 或本地 macOS 的 `quickLook`）。
右键菜单只提供文件 URI，未提供选区；该路径仍通过短暂的 provider 调用捕获实际文档和位置，
随后立即结束 provider，不返回 Build Lens 卡片。耗时查询和详情显示独立完成。
命令面板能取得活动编辑器时，不需要调用 Hover。其他插件的悬浮内容仍由 VS Code 控制。

固定的 `devicePreview.snapshot` 设置优先于工作区保存的选择。若切换后仍使用旧文件，
先检查这个设置；已经打开的视图需要重新查询，不会随选择自动换成另一份证据。
Python 当前要求 3.12+ 和 pyelftools，避免直接落到 Xcode 自带 Python 3.9。

Hover 中的 Keep open 使用公开的 Show/Focus Hover 命令聚焦现有卡片，
不是永久固定的自定义窗口；滚动、切换编辑器或源码点击仍可能关闭它。
原生 Hover 的布局和多个 provider 合并由 VS Code 控制。

完整详情默认使用通用 VS Code 浮窗，宿主不支持浮窗命令时使用相邻详情页；
本地 macOS AppKit/WebKit 小窗通过 `devicePreview.presentation: quickLook` 显式启用。macOS helper 使用本地 IPC，没有启动 HTTP 服务。
通用包内的 helper 同时含 Intel 和 Apple Silicon 架构；
Windows/Linux 原生端到端和 remote workspace 尚未完成验证。

UI 跟随公开的 `vscode.env.language`，英语默认/回退，提供简体中文；
C 类型、符号、DTS 路径和原始证据不翻译。真实宿主英语已验证，
简体中文展示逻辑有测试，但当时请求中文的宿主实际仍报告英语，不能称为中文宿主实测通过。

## 10. VS Code 插件是不是最好的方式

对于“选中源码 → 右键或 Hover → 源码旁看具体 build 结果”，**它是当前最合适且已有
验证基础的第一入口**。VS Code 公开提供 Hover、编辑器命令和 Webview；
无需修改宿主内部实现。这个判断不意味着解析核心应该绑定 VS Code。

| 入口 | 最适合承担的职责 | 当前状态与取舍 |
| --- | --- | --- |
| VS Code 插件 | 文件/选区上下文、源码旁快速查看、结构化详情 | 已实现；精确永久 Pin 受公开 Hover 能力约束 |
| CLI / JSON | 稳定提取、查询、验证、跨宿主复用 | 已实现；自动化的基础接口 |
| west 扩展 | Zephyr 用户熟悉的生产快照命令 | 官方支持扩展机制；本项目尚未注册该命令 |
| skill | 决定何时构建、提取及交付证据 | 可采用工作流规范；本次未修改全局 skill |
| MCP / 插件面板 | Agent 结构化调用和宿主支持的报告界面 | 后续 adapter；工具调用不自动等于 Changes 选区接口 |
| 独立 HTML | 导出、分享、无插件查看 | 已实现；缺少原生编辑器选区上下文 |
| LSP | 多编辑器共享基础 Hover 协议 | 后续可评估；多 build、快照状态和完整图仍需要客户端 UI |

Copilot 在 VS Code 中可以与编辑器插件共存；源码旁能力来自 VS Code，
而不是要求由 Copilot 自己解析 ELF。原生 diff 的公开 provider/command 路径已经验证，
完整的真实 Copilot 生成 Changes 右键流程仍是单独验收项。

2026-11-18 官方文档核查：OpenAI 提供 skill、MCP，以及面向 ChatGPT 的插件侧面板和
文件查看器扩展说明。这些不能直接当作 Codex 原生 Changes 的选区事件、行 hover 或
右键菜单契约。当前项目没有验证该接口，也没有实现原生 Changes 选区联动。
应保留 Agent 交付明确预览入口的方式，等待宿主接口被确认后再接 adapter。

## 11. 一个安装包适配 macOS、Linux、Windows

26.1.0 交付一个 `zephyr-build-lens-26.1.0-universal.vsix`，没有 TargetPlatform 限制。
此前 0.9.1 的 darwin-arm64 包属于历史版本，不作为跨平台交付。

| 部分 | 通用包的行为 |
| --- | --- |
| Hover、DTS、C 对象树 | 三平台共享 VS Code 与 Python 实现 |
| 完整详情 auto | 优先 VS Code 浮窗，不支持时使用相邻编辑器 |
| quickLook | 同包内可选 macOS 13+ 功能，显式设置；含 arm64/x86_64 两个架构 |
| 编译器 | 接受 `.exe`；Windows command 字符串按 C-runtime 规则处理，优先使用 arguments 数组 |
| response file | 展开后移除输出/依赖写入参数，循环拒绝，响应文件哈希进入输入清单 |
| 编码与路径 | 显式 UTF-8；处理预处理行标记转义、Make drive letter 和 Ninja 路径转义 |
| 跨机器 snapshot | 仍需要对应源码/build/编译器上下文；复制 JSON 不会自动迁移绝对路径 |

当前 macOS 上的安装、真实 ELF/宏查询、平台分支及 Windows 参数契约有验证。
Windows/Linux 的原生端到端运行，以及 Intel Mac helper 实际运行，仍应单独验收；
双架构文件检查不能替代每个系统的实际测试。详见
[平台说明](../../extensions/vscode/PLATFORMS.md)。

## 12. 当前验证边界与后续顺序

已有验证记录见仓库本地的 `build/device-preview/editor-v0.9.0/validation.md`
和 `editor-v0.9.1/validation.md`：49 项 JavaScript 测试、安装后的 VS Code Agents
窗口原生 diff provider/命令检查，以及图标版隔离安装。它们是已有记录，
不表示本文编写时重新执行了全部验证。

已有 regulator 和 UART 的真实产物解析覆盖两类驱动。当前仍应保留的限制包括：
历史构建源码未追溯验证、真实 Copilot Changes 完整交互未验收、永久 Pin 未实现、
Windows/Linux 原生端到端和 remote 未验收、没有板上运行状态证据。

第一版功能冻结后，优先补的是可重复的构建证据闭环：统一 build/preview 状态、
首次构建输入发现、失败尝试关联和快照发现。随后再加入 west adapter、
更深的宿主交互或其他编辑器。详细建议与验收条件在工作流 Guide 中。

## 13. 参考资料

以下公开能力于 2026-11-18 核查；本地行为以对应源码和验证记录为准。

- [VS Code Programmatic Language Features](https://code.visualstudio.com/api/language-extensions/programmatic-language-features)：公开 Hover provider。
- [VS Code Commands](https://code.visualstudio.com/api/extension-guides/command)：编辑器命令与 command URI。
- [Zephyr west extensions](https://docs.zephyrproject.org/latest/develop/west/extensions.html)：自定义 west 命令。
- [Zephyr build/flash/debug](https://docs.zephyrproject.org/latest/develop/west/build-flash-debug.html)：构建参数及多 domain。
- [CMake add_custom_command](https://cmake.org/cmake/help/latest/command/add_custom_command.html)：POST_BUILD 的执行语义。
- [GCC Preprocessor Options](https://gcc.gnu.org/onlinedocs/gcc/Preprocessor-Options.html)：directives-only 预处理选项。
- [OpenAI Build skills](https://learn.chatgpt.com/docs/build-skills)：工作流指令与可附带脚本。
- [OpenAI MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)：Agent 工具连接。
- [OpenAI Plugin Extensions](https://developers.openai.com/plugins/build/extensions)：ChatGPT 的面板/文件入口；不据此推断 Codex Changes 接口。


构建集成更新：26.0.0 的一次启用、普通 west build 自动快照与撤销流程见
[外置构建集成](BUILD-INTEGRATION.zh-CN.md)。该流程不修改官方 west build。


## 代码学习入口

会 Python、刚开始读 JavaScript 时，请从 [源码学习路线](READING.zh-CN.md) 开始。
其中包括实际语法对照、完整实现调用链和从源码生成 VSIX 的步骤。
