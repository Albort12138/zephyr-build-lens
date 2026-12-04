<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Zephyr Build Lens 实现原理：从构建产物到源码旁的预览

适用当前源码：扩展 26.0.0，Python 核心 26.0.0。
本文关注各个模块为什么存在、输入输出是什么，以及证据能证明到哪里。
前置阅读：[JS 语法导读](JAVASCRIPT.zh-CN.md)。打包另见 [PACKAGING](PACKAGING.zh-CN.md)。

## 1. 必须分开的五种信息

| 信息 | 实际来源 | 不能据此断言什么 |
|---|---|---|
| linked device/config/data 初始值 | 最终 ELF 字节 + DWARF 类型 | 不能当成运行时 RAM/硬件状态 |
| 最终 DTS node 和属性 | 本次 build 的 DTS 输出 | 不能单独证明生成了一个 C device |
| 当前宏的展开结果 | 保存的编译上下文 + 当前源码预处理 | 不能直接冒充旧 ELF 的源代码 |
| 改动关联 | Git 范围 + DWARF/DTS/token 证据 | 不能冒充完整影响分析 |
| 构建与源码的一致性 | receipt、输入内容哈希、ELF 身份 | 不能由 commit SHA 或 mtime 单独代替 |

这些信息通过明确的身份和引用组合，而不是提前压成一个“正确/错误”的绿灯。
同一结果可以同时是“有实际 ELF 值”“当前内容未再变化”“旧构建来源未验证”“没有基线”。

## 2. 进程、文件与状态的拥有者

```mermaid
flowchart TB
  subgraph Host[VS Code 扩展宿主 Node]
    E[extension.js 装配与生命周期]
    Q[query.js 请求校验]
    H[hover.js 与 Markdown]
    R[render.js 生成 HTML]
    E --> Q
    Q --> H
    Q --> R
  end
  subgraph Py[短期 Python 子进程]
    CLI[cli.py]
    Core[ELF / DTS / Git / 宏追踪]
    CLI --> Core
  end
  Q -->|argv| CLI
  CLI -->|stdout JSON| Q
  R --> Browser[Webview: panel.js]
  Browser -->|有限消息| E
  Build[west / CMake] --> BI[build_integration.py]
  BI --> CLI
  BI --> Files[receipt / snapshot / index]
  Files --> Q
```

Python 查询不是常驻语言服务器。JS 通过 execFile 启动进程、等待结果并解析 stdout。
原生 Hover 也不是 HTML 页面：它由 VS Code 根据 Markdown 渲染。
只有显式 Details 才创建 Webview 或可选 macOS helper。

状态的位置决定其有效范围：

| 状态 | 所在位置 | 生命周期 |
|---|---|---|
| 当前 Hover token、正在打开的 panel | Node 内存 | 当前扩展宿主运行期间 |
| 手动 snapshot、Python、已选 build 路由 | context.workspaceState | 此 VS Code workspace 的持久状态 |
| 固定 snapshot/presentation | VS Code configuration | 按设置作用域生效 |
| west 参数和运行文件登记 | `.west/config`、`.west/build-lens` | 整个 west workspace |
| 一次构建尝试 | `<build>/build-lens/status.json` | 可更新，描述最后可观察尝试 |
| 一个成功提取结果 | `<build>/build-lens/snapshots/<id>/` | 不可变报告目录 |
| 最新成功快照路由 | latest.json / workspace index.json | 可更新的指针，不是快照内容 |

其他 VS Code workspace/window 不会天然共享 context.workspaceState。
当前自动路由使用本 workspace 登记的 west 路径；只在 CLI 生成快照不等于已替所有编辑器窗口完成登记。

## 3. 启用构建集成具体做了什么

调用链：

```text
package.json: devicePreview.enableBuildIntegration
  → extension.js: activate()
  → build-integration.js: registerBuildIntegration() / manage()
  → resolveRuntime()
  → Python build_integration.py enable
  → register()
     → config_at()
     → install_runtime()
     → module_arguments()
     → configure_build()，如果选择了已有 build
```

JS 负责路径选择、信任检查、解释器选择、进度和错误显示。
Python 负责真实修改与证据。不在 JS 中另写一套 west 参数编辑算法。

### 3.1 参数合并和缓存

west 的 `build.cmake-args` 是一段按 shell 规则拆开的参数字符串。
Python 用 shlex.split 读取为 argv，识别两个额外模块变量，保留其他参数。
同一个 CMake 缓存变量重复赋值时，以最后一次赋值为准；不能简单把所有同名参数当作可追加列表。
模块列表内部才使用分号。

例如原本有 A、B，启用后保留 A、B 并加入 Build Lens；不设置替代整个默认模块集合的 ZEPHYR_MODULES。
已有 build 先经 `build-directory.js` 核对缓存与源码根。报告目录中的快照只提供候选路径，
必须再次选择并验证真实缓存；CLI 的 `configured_build()` 在写配置前重复验证。
CMakeCache 按行解析，避免空行和注释被合并进键名。

已有 build 另有自己的 CMakeCache，configure_build 还会保留其缓存中的额外模块。
如果 WEST_CONFIG_LOCAL 指向另一个配置文件，初始化拒绝跨工作区写入，而不是悄悄修改其他位置。

配置写入前保存备份。配置已保存、随后 CMake 配置失败，是明确的部分完成状态；
当前实现会报错，不会假装整个操作已经回滚。

### 3.2 为什么复制稳定 runtime

CMakeCache 和 Ninja 规则里缓存的是绝对工具路径。
若它直接指向 `.vscode/extensions/...26.0.0/core`，用户卸载/升级插件就可能使原构建规则失效。
因此安装到：

```text
.west/build-lens/runtime/<内容标识>/
  settings.json            # 解释器、west workspace、默认范围
  core/zephyr_build_lens/*.py
  core/zephyr_build_lens/resources/template.html
  zephyr/module.yml
  zephyr/CMakeLists.txt
```

内容标识由运行文件和 settings 内容计算，重复启用同一套内容不会再加入重复模块。
旧 runtime 保留以服务仍然引用它的旧 build。更新源码或 VSIX 不会自动替换所有 build 的缓存路径。

### 3.3 为什么仅重新运行 CMake 就够

模块接入需要写入构建规则，而不是先执行完整编译。
configure_build 使用 argv 运行 `python -m west build -d ... --cmake-only -- ...`。
它断言缓存的 ZEPHYR_BASE 与选定源码一致，随后仅更新规则。
真正的编译、链接和提取留给下一次普通 west build。
[west 的持久参数机制](https://docs.zephyrproject.org/latest/develop/west/build-flash-debug.html#permanent-cmake-arguments)
是外置接入的配置入口，不需要修改官方 build 命令。

## 4. CMake 怎样把记录和提取放进构建图

看 [build_module/zephyr/CMakeLists.txt](../../src/zephyr_build_lens/zephyr/CMakeLists.txt)。

模块被遍历时，Zephyr 可能尚未创建最终 ELF target。
`cmake_language(DEFER DIRECTORY "${CMAKE_SOURCE_DIR}" CALL build_lens_attach)`
把装配动作延后到应用顶层目录处理结束，再取得 logical_target_for_zephyr_elf。
这利用的是 [CMake DEFER](https://cmake.org/cmake/help/latest/command/cmake_language.html#deferring-calls)
的执行时机，不能把它理解成后台线程。

```text
build_lens_inputs 自定义 target
    ↓ zephyr_interface 的依赖向使用者传递
依赖该接口的编译目标
    ↓
最终 ELF target
    ↓
build_lens_snapshot，自定义 ALL target
```

还给最终 ELF 加了输入记录依赖。模块依赖当前 Zephyr target 布局，检查不到就明确报错。
这不表示已支持所有历史 Zephyr 版本、生成器或 sysbuild 组合。

ALL target 在无代码变化的构建中也会运行；它没有产生 CMake 认为恒定存在的单个输出文件。
因此每次可以记录尝试，Python 再决定是否复用快照。仅使用 POST_BUILD 则不会覆盖 no-op build。

构建图完成最终 ELF 的依赖，不等于整个 west 命令或 sysbuild 其他 image 都成功。
receipt.kind 为 build_graph 的结果必须保留这个范围限制。

## 5. 构建尝试与发布状态

`capture()` 收集已知输入哈希，写入 `started_or_unfinished`。
`snapshot()` 在 ELF target 依赖完成后重新观察输入、检查稳定性、提取或复用结果。

```mermaid
stateDiagram-v2
  [*] --> Started: capture
  Started --> Started: 编译/链接失败，无发布
  Started --> Extracting: ELF 依赖完成
  Extracting --> Completed: 完整报告与路由已发布
  Extracting --> SnapshotFailed: 提取失败
  Completed --> Started: 下一次构建
  SnapshotFailed --> Started: 重试
```

Started 无法区分“仍在构建”和“已经失败”。配置阶段失败甚至可能发生在 capture 之前。
需要整个命令的准确退出码时，现有 record-build 显式包装器才有这层观察能力。

快照目录不覆盖；latest.json 和 index.json 只指向完整提取的结果。
单文件发布使用旁边的临时文件加 rename。多个文件的发布不是数据库式全局事务，
索引写入/登记还需要独占锁；写锁超时不会擅自删除另一个构建可能持有的锁。
失败不会把旧完整快照变成“当前成功结果”。

no-op 复用同时检查输入/ELF/review 与已有快照是否仍匹配，以及是否需要提高来源证据。
只比较 mtime 或只比较 ELF 大小是不够的。

## 6. extract 怎样组装 snapshot

`cli.extract()` 的重要阶段：

1. build_context 读取 CMakeCache，确定 build 和源码根。
2. review_range 冻结范围端点、patch 内容摘要、文件和 hunks。
3. 记录 ELF 身份；收集 input_manifest。
4. Image.extract 解码 linked device 和可达对象。
5. tree_nodes 读取最终 DTS，join_devices 连接两边的身份。
6. 读取 receipt，独立判断来源一致性；计算文件/声明关联。
7. 如果显式提供 baseline，则比较两份构建证据。
8. verify 再检查内容，拒绝提取期间混入源码或产物变化。
9. 生成 ID，写 JSON、patch、Markdown 与独立 HTML 报告。

简化的模型结构如下，字段值仅为示意：

```json
{
  "schema": "zephyr-device-preview/1",
  "id": "content-derived-id",
  "tool": { "version": "26.0.0", "implementation_sha256": "..." },
  "source": { "workspace": "/source/zephyr", "revision": "..." },
  "inputs": { "files": { "/source/driver.c": "sha256..." }, "limitations": [] },
  "build": { "directory": "/build", "board": "board", "source_correspondence": "..." },
  "review": { "scope": "uncommitted", "baseline": "resolved-head", "patch_sha256": "..." },
  "devices": [],
  "objects": {},
  "associations": [],
  "comparison": { "status": "unavailable" }
}
```

`objects` 用符号名索引实际对象；`devices` 保存稳定设备身份与对象引用。
展示使用的 selection model 还有 invocation/segment/source_range 等信息，但不等于 snapshot schema。

## 7. ELF + DWARF 如何读到 config 字段

### 7.1 三张表

`Image.__init__()` 读出：

- ELF section 的目标地址、大小和字节；SHT_NOBITS 视为镜像初始零值。
- 符号表中的对象/函数地址、大小和名称。
- DWARF 的变量、类型、成员偏移、声明文件与行号。

它还检查 DWARF 变量的地址位置与 linked symbol 是否一致。
只靠 C 文件里出现某个变量名不足以证明该对象进入最终镜像。

### 7.2 目标地址不是文件偏移

假设某 section 目标地址为 `0x20000000`，config 位于 `0x20000020`。
读取它时先找到包含该地址的 section，再取 section 数据偏移 `0x20`。
不能直接把 `0x20000020` 当成 ELF 文件的 seek 偏移。

### 7.3 按类型递归

以示意结构为例：

```c
struct rail_config {
    uint32_t voltage_uv;
    const struct descriptor *descriptor;
};
```

DWARF 告诉解码器 voltage_uv 的类型、大小和成员偏移，decode 读取对应字节，按目标端序解释。
遇到 descriptor 指针，先读指针数值，再尝试匹配 ELF 符号，检查可用类型证据，返回 ref 或 unresolved。
实际布局以编译器 DWARF 为准，不使用宿主 Python 的 ctypes 猜 MCU 对齐方式。

### 7.4 引用图与循环

从类型确认为 device 的根符号出发，将 config、data、API、descriptor 等可达对象放入 pending 队列。
解码前先占位，避免 device→parent→children→device 的循环导致无限递归。
共享 API 只保存一个对象，但可由多个设备引用。

当前限制包括深度 16、数组至多 256 项、对象至多 4096 个；
bitfield、复杂 location、缺少类型、重复局部符号等不能可靠解码的情况保留 unresolved。
union 显示重叠解释，不猜当前活动分支。函数指针可关联函数身份/来源，不代表已执行其函数体。

### 7.5 十六进制为什么在 Python 格式化

JS Number 不能精确表示所有 64 位整数。report.presentation 在 Python 中先生成精确 value_hex，
JS 优先显示该字符串；原始 snapshot 仍保留 numeric/raw 证据。
例如一个已知宽度 32 位的 -1，显示为 `0xffffffff`，另外附 signed -1，不能丢弃其有符号语义。
如果原始字节未知，就不能只为了好看而随意补一个类型宽度。

## 8. DTS 为什么既是树，又不等于 C 对象结构

`tree_nodes()` 使用该 Zephyr 源码自带的 dtlib，读 build 中的 zephyr.dts.pre，缺失时回退 zephyr.dts。
生成头文件中的 ordinal 表把 `__device_dts_ord_N` 与节点路径连接起来。

node 的最终属性位置来自 dtlib 解析的预处理行标记；它不提供所有被后续覆盖/删除的完整历史。
`join_devices()` 保留所有相关 DTS 身份，而不只保留在 ELF 找到的对象。

```text
DTS 包含关系：/soc/pmu/regulator@0
C 引用关系：device.config → cfg.parent → controller_device
供电关系：cfg.supply → 另一个 regulator device
```

三种关系不能互相替代。页面的 topology.js 只建立 DTS 包含树；
structure.js 沿实际保存的 C 指针和字段展示对象。

在 DTS 选区查询中，source_blocks 识别当前源文本的路径/唯一 label，query_node 查保存的最终节点。
如果语法或 label 关系模糊，需要显式 node-path；用户选择路径不等于证明该选区参与了构建。
DTS node、C struct、struct device 并非一对一：某些节点没有 device，某些节点生成多个对象。

## 9. 宏预览为什么不能简单 gcc -E 后搜索名字

复杂宏可能 token-paste、条件生成多个实例，或只填一段 initializer。
直接搜索字符串不能区分“本次调用生成”“其他宏生成”“同名候选”“没有被链接保留”。

### 9.1 编译上下文来自哪里

preprocess_command 从 compile_commands.json 找实际 translation unit，保留 include 路径、宏定义等上下文。
先展开 @response 文件，再移除 `-o`、依赖文件写入等输出选项，使用 GCC `-E` 只预处理。
头文件选区必须选择一个实际 C translation unit，不能凭空编译孤立头文件。
[GCC 预处理选项](https://gcc.gnu.org/onlinedocs/gcc/Preprocessor-Options.html) 解释这些开关的作用。

### 9.2 有校验的标记插桩

trace_expansions 的核心过程：

1. 正常预处理得到未插桩 token 基准。
2. 使用 directives-only 流保留真实的 include/条件选择与宏定义。
3. 仅对选定文件/行的那一份宏定义，在内存里加入唯一 BEGIN/END 标记。
4. 标记参数通过 stringization 记录；可支持时还加入源片段 PART 标记。
5. 再预处理该流，记录每个调用开始/结束、声明顺序、参数和片段范围。
6. 删除标记后，要求所有 token 与未插桩基准完全相同。

以下只是说明原理的伪代码，不是可直接编译的产品实现：

```text
#define MAKE(inst) BEGIN("inst") 原宏正文 END
展开：BEGIN("0") cfg_0 ... device_0 ... END
去掉标记：cfg_0 ... device_0 ...
必须与原始未标记展开的 token 序列一致
```

如果分段插桩不安全，query_selection 尝试较粗的整体宏追踪；整体 token 仍不一致就报错。
不修改 workspace 源文件，不重新编译，不用 LLM 求宏常量。
变参、directive-only/条件用途及复杂语法仍有覆盖限制；这里不是一个完整 Clang AST 前端。

### 9.3 如何保持函数和对象的生成顺序

declaration_spans 在 token 流里识别保存对象的声明，function_spans 识别发出的函数定义。
query_selection 把二者按 token 起点排序，形成 `declaration_sequence`。
因此 init 函数、children 数组、config、device 可以按照宏实际发出顺序展示，
而不是把所有对象按符号名排序成平铺列表。
函数正文的展开文本来自当前预处理；DWARF 只为能确认的 linked 函数补身份信息。

### 9.4 宏只生成字段时怎么办

若调用位于已识别对象的 initializer 内，尝试定位受支持的 `.field.subfield` 路径，
然后从 snapshot 的已解码值取字段；不能证明路径时保留不确定性。
对象到设备使用反向 owners 索引，因此一个共享 descriptor 可关联多个 device。

“该宏在这个 initializer 上下文中发出 token”不等于“本次 patch 的这一行必然改变了该字段”。
与基线的真实值比较和行级因果影响是另外两层问题。

## 10. Git 范围、关联与字段比较

review_range 将 scope、已解析端点、patch 摘要和 hunks 一起保存。
`uncommitted` 除 git diff HEAD 外，代码还通过 ls-files --others 收集未忽略的未跟踪文件并生成新增 patch。
`staged` 比较 HEAD/index，还逐文件检查 index blob 是否与实际工作区一致。
patch 模式可做 reverse-apply 上下文检查，但不把它称为全树身份匹配。

associations 当前以文件级 DWARF declaration/function 和 built-DTS 来源为主。
共享头文件、宏、Kconfig 等参与构建时，会附上 broader_candidates 与限制说明，
不是将所有候选设备宣称为已完成分析的受影响设备。

compare 只在用户显式给 baseline 时工作，检查 schema 和 board。
当前 semantic_fields 重点比较 config/API，忽略纯链接地址变化、源码行号移动；
不自动对运行时 data 状态或函数体语义做差异分析。
API 函数指针符号未变化，也不表示函数实现没有行为变化。

## 11. 从选区到 Hover 的完整过程

```mermaid
sequenceDiagram
  participant U as 用户/编辑器
  participant H as hover.js
  participant Q as query.js
  participant P as Python CLI
  participant V as VS Code Hover
  U->>H: Inspect / Hover 请求
  H->>Q: document + selection
  Q->>Q: 选择快照、记录编辑缓冲哈希
  Q->>P: selection argv + snapshot + hash
  P->>P: 检查内容、预处理并关联保存对象
  P-->>Q: UTF-8 JSON model
  Q->>Q: 再检查文档哈希和 snapshot ID
  Q-->>H: 完整查询结果
  H->>H: 保留短期 token/model
  H-->>V: Markdown + 允许的命令链接
```

快照优先级是：显式 Hover 请求绑定 → 固定设置 → 手动已选快照 → 已登记构建索引 → 交互选择文件。
自动 Hover 不弹文件/多板选择框；多个 build 时提示明确选择，既有 build 没有快照时也不切到另一个板。

VS Code 行号从 0 开始，CLI 从 1 开始；selection 的结束位置是排他的。
query.js 修正结束于下一行列 0 的情况，再把 documentHash 传给 Python。
仅检查文件 mtime 不能识别未保存编辑，所以必须绑定编辑缓冲内容与磁盘内容。

显式 Inspect 先打开带焦点的“正在解析”卡片，再执行查询，完成后替换内容并补一次聚焦。
其 range 覆盖宏定义的完整起止行，而不是正文光标处的零宽范围。取消会清除 pending 请求；
晚到结果、晚到的被动 Hover、期间变化的源码或选区都不能抢回已关闭的卡片。
`devicePreview.inspectPending` 只控制等待期间的 Escape，不写入用户 Hover 设置。
原生 Hover 的焦点、点击、滚动和鼠标离开行为最终由 VS Code 管理，不等于永久固定。

相同快照内容、解释器、选区、源码哈希和命令的并发查询共享正在运行的子进程；完成即移除。
后续查询仍重读快照并重新校验内容，不缓存旧的 freshness 结论。Python 的预处理行标记只在
一次输出流内记忆路径解析结果，避免反复解析同一头文件；跨查询不共享路径缓存。

Hover token 只引用 Node 内存中有期限、有限数量的请求，不把整个 snapshot 写进 command URI。
“Keep open”聚焦原生 Hover，不是永久 pin；公开 API 下点击/滚动/离开编辑器仍可能使它消失。

## 12. Details 页面为什么还有 HTML

原生 Hover 的内容能力是 Markdown；完整字段、子树、对象跳转、选区动画需要 Details 页面。
render.js 在 Node 中生成 HTML，并将 model、纯翻译函数、纯 topology 函数和 panel.js 注入。
panel.js 在浏览器执行，不拥有 Node 文件访问能力。

HTML 转义、JSON 嵌入转义和 CSP nonce 各有目的：

- 对象名、源码内容不能作为未转义 HTML 执行。
- JSON 字符串中的尖括号不能提前结束承载它的 script 元素。
- CSP 只允许本次生成的带 nonce 的 script/style。
- 点击源文件只能发消息，extension.js 再按模型允许路径集合验证。

选区高亮带 source path、范围、snapshot ID 和内容 valid 标志。
页面仅高亮经确认的 source_range 重叠项；过期内容清除高亮，不按名称相似制造字段关联。

## 13. 可选 macOS 小窗如何复用页面

quicklook.js 适配同一套 panel 小接口，启动独立 Swift helper。
它们通过一行一个 JSON 的 stdin/stdout 协议传递 render、post、show、close。
Swift 创建 NSPanel/WKWebView，注入 acquireVsCodeApi shim，
使同一份 panel.js 仍可通过消息桥请求导航。

默认 Hover 不启动 helper。Windows/Linux 使用共享 VS Code 展示，不执行 Mach-O 文件。
helper 与 Webview 的启动、关闭、错误可能竞态，所以 Node 端 finish 必须幂等。

## 14. 建议的断点和观察项

| 想理解的问题 | 断点 / 输出 | 看哪些字段 |
|---|---|---|
| 为什么还选到旧快照 | query.js 路由段 | explicitSnapshot、configuration、workspaceState、index entry |
| 为什么 Python 起不来 | runtime.js inspectPython | version、pyelftools、command、stderr |
| 为什么该宏关联多个设备 | query_selection 的 owners/call.devices | 共享对象、生成对象、调用边界 |
| 为什么 config 值是这个数 | Image.decode | die.tag、member offset、raw、byteorder |
| 为什么 node 没有 device | join_devices | built DTS status、ordinal、linked symbol |
| 为什么只高亮一部分 | source_segments / source_range | token 校验结果、source hash、选区范围 |
| 为什么构建后没刷新 | status.json / latest.json / index.json | unfinished、snapshot_failed、build/source identity |
| 为什么字段 diff 为空 | compare / semantic_fields | 是否有 baseline、config/API 字段、行为函数关联 |

调试说明见 [打包与开发文档](PACKAGING.zh-CN.md)。不要为了学习绕过 unresolved、stale 或无基线提示；
这些状态本身就是实现的一部分。
