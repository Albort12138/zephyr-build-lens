<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Zephyr Build Lens：构建与 Agent 工作流 Guide

核对日期：2026-11-18。原理、模型和宿主比较见[实现 Guide](GUIDE.zh-CN.md)。
本文给出当前 CLI 可以采用的调用配方，并明确下一阶段需要实现的部分。
现有全局开发/验证 skill、west 注册和 CMake 构建脚本尚未被本文自动修改。

## 1. 推荐的接入点

把 snapshot 作为一次构建的后续产物：**构建前记录 → 执行真实构建 → 成功后提取 → 验证 → 交付**。
构建成功和预览成功分别报告。提取失败不改变固件已经构建成功这一事实，
也不能发布旧快照冒充当前结果。

```mermaid
sequenceDiagram
    participant A as Agent / skill
    participant R as record-build
    participant B as CMake / west
    participant X as extract / verify
    participant U as 用户 / VS Code
    A->>A: 明确源码、build、board、review 范围
    A->>R: 包装真实构建 argv
    R->>R: 观察构建前输入身份
    R->>B: 执行已有构建命令
    B-->>R: 退出状态
    R->>R: 保存构建后输入、ELF、命令和状态
    alt 构建成功
        A->>X: 明确 receipt、review scope、可选 baseline
        X-->>A: 新目录中的 snapshot 和报告
        A->>X: verify snapshot
        A-->>U: build 状态、preview 状态、快照路径
        U->>U: 阅读 Changes，Inspect Build Output
    else 构建失败
        A-->>U: 失败尝试；上一份成功快照仅供历史查看
    end
```

这个接法不增加第二次完整构建。no-op 的增量构建仍可产生新的 review 快照，
因为 review 范围可能变化，即使 ELF 没有重新链接。

## 2. 前置条件与目录约定

每个 board、application、配置组合使用独立且持久的 build 目录。
同一个 build 目录的构建、提取和修改应串行；不同 build 的证据分别保存。
证据目录放在 review 范围之外，或放在已经被 Git 忽略的输出目录，
避免 `uncommitted` 把生成的报告再次收进自己的 patch。

命令示例使用 Bash。把以下绝对路径替换成实际值；Windows PowerShell 不是这一配方的验证范围。

```bash
export ZEPHYR_BASE=/absolute/zephyr-worktree
PYTHON=/absolute/venv/bin/python
CLI=/absolute/zephyr-tool-worktree/src/zephyr_build_lens/cli.py
BUILD=/absolute/builds/board-application-config
APP=/absolute/zephyr-worktree/samples/your-application
BOARD=your_board/your_soc/your_core
EVIDENCE=/absolute/review-artifacts/board-application-config
```

工具源码可以在独立 checkout，`--source` 必须指向**实际构建的 Zephyr worktree**。
Python 要满足 3.12+、pyelftools 和构建所需的 Zephyr 依赖，编译器、Ninja 和 west
需要在相同环境中可用。ELF 需要可用的 DWARF；项目应在构建配置中保留所需调试信息。

## 3. 首次构建：先配置，再包装实际编译

当前 `record-build` 在启动子命令之前读取 `CMakeCache.txt` 的 `ZEPHYR_BASE`，
因此空 build 目录必须先配置。可以在已准备好的 west workspace 中执行：

```bash
west build --cmake-only -d "$BUILD" -b "$BOARD" "$APP" -- \
  -DCMAKE_EXPORT_COMPILE_COMMANDS=ON
```

也可以在模块解析已经明确的环境中直接配置：

```bash
cmake -S "$APP" -B "$BUILD" -GNinja \
  -DBOARD="$BOARD" -DCMAKE_EXPORT_COMPILE_COMMANDS=ON
```

这两个命令是替代方案，选择其一。先确认 cache 的 `ZEPHYR_BASE`、application、board
与目标一致，再进入下一节。配置阶段失败时尚无有效快照，保留日志和上一份成功结果。

第一次实际编译会发现新的头文件依赖。当前 wrapper 比较构建前后已观察外部输入，
新依赖不在前一清单时，`stable_observed_inputs` 会为 false，提取状态可能为
`receipt_source_mismatch`。这不等同于确认源码真的发生了修改，也不能称为已验证对应。
按原状保留范围限制，等下一次本来就需要的增量构建继续记录；
不要为制造一个更好的状态额外完整构建。

后续可以通过完善构建前的依赖发现或编译事件记录，支持首次构建的完整证据链；
当前没有 begin/finalize 命令，不能在配方中假设存在。

## 4. 已配置 build：当前可采用的完整配方

以下函数使用真实 `cmake --build` 命令，review 范围为 `uncommitted`。
如果既有流程必须使用 west，可以将 argv 替换成 `west build -d "$BUILD"`，
仍保持相同的输入和失败处理。不要用无关的成功命令代替构建。

```bash
build_with_preview() (
  set -u
  mkdir -p "$EVIDENCE" || return 1
  attempt_dir=$(mktemp -d "$EVIDENCE/attempt-XXXXXXXX") || return 1
  receipt="$attempt_dir/receipt.json"

  if "$PYTHON" "$CLI" record-build \
      --build-dir "$BUILD" --source "$ZEPHYR_BASE" \
      --receipt "$receipt" -- cmake --build "$BUILD"; then
    if "$PYTHON" "$CLI" extract \
        --build-dir "$BUILD" --source "$ZEPHYR_BASE" \
        --scope uncommitted --receipt "$receipt" \
        --output "$attempt_dir/preview"; then
      if "$PYTHON" "$CLI" verify "$attempt_dir/preview/snapshot.json"; then
        printf 'BUILD=passed PREVIEW=generated; inspect correspondence in JSON\n'
        printf 'SNAPSHOT=%s\n' "$attempt_dir/preview/snapshot.json"
        return 0
      else
        printf 'BUILD=passed PREVIEW=stale-or-unverifiable\n' >&2
        return 1
      fi
    else
      printf 'BUILD=passed PREVIEW=extraction-failed\n' >&2
      return 1
    fi
  else
    build_rc=$?
    printf 'BUILD=failed-or-wrapper-error PREVIEW=not-refreshed\n' >&2
    printf 'ATTEMPT=%s\n' "$attempt_dir" >&2
    return "$build_rc"
  fi
)

build_with_preview
```

`verify` 返回 0 只说明检查时未变；返回 2 表示 stale，其他非零表示检查失败。
返回 0 时还要读取 `build.source_correspondence` 和 `review.workspace_match`，
决定报告为已观察对应、历史未验证或范围不一致，不能把它们统一翻译成 verified。
函数整体非零可能仅代表预览阶段失败，日志中的 BUILD/PREVIEW 才区分了两阶段。

配方每次创建独立 attempt 目录，不覆盖已发布快照。wrapper 正常取得子进程退出码后
保存 receipt；若进程无法启动、被中断或 wrapper 自身异常，可能没有回执。
缺失回执应记为未知/包装失败，不能推断构建成功。

当前提取先写 JSON，再写报告，并非整个目录的原子发布。报告渲染失败可能留下
部分目录。以 `extract` 成功返回并且 `verify` 完成为交付条件；失败目录保留排查，
重试使用新目录。

### 4.1 使用别的 review 范围

在函数的 extract 命令中替换 scope 参数，选择其中一种：

```text
--scope staged
--scope unstaged
--scope commit --target COMMIT
--scope branch --base BASE_REF --target TARGET_REF
--scope patch --patch /absolute/review.patch --base BASE_REF
```

构建始终读取工作树。选了 staged 并不会自动用 index 构建；若有未 staged 的同文件编辑，
要明确报告 scope mismatch。需要严格的 index/commit 产物时，准备隔离源码和 build，
保持用户当前工作区内容。

### 4.2 有真实旧快照时

给 extract 追加 `--baseline /absolute/before/snapshot.json`。
先检查 board、application、overlay、Kconfig、模块和工具链的可比性。
缺少旧快照就报告“无可用基线”。补建基线使用独立源码和输出目录；
不能 reset/stash/覆盖当前修改去制造 before 结果。

### 4.3 只有历史产物时

直接执行 `extract --build-dir ... --scope ... --output ...` 可以生成可读结果，
但没有回执就保留 `unverified_legacy_build`。对现有产物重新提取元数据，
不能追溯证明当时未提交的源码身份。

## 5. 如何放进开发和板级验证 skill

### 5.1 Zephyr 开发 skill

对现有 `my-zephyr-feature-dev`，建议放在 Phase 2 每个 smoke build 的位置：

```text
选定修改和构建矩阵
→ 每个 build 确认 workspace / board / 配置
→ 首次配置（如需要）
→ record-build 包装该项实际构建
→ 成功后 extract + verify
→ 原有测试 / compliance
→ 交付 Changes 和该项 snapshot 路径
```

不要等到最后汇报才对可能已被下一轮修改覆盖的 build 做提取。
构建后再次修改驱动、overlay、Kconfig 或其他已观察输入，上一份结果就需要标记 stale。

### 5.2 板级验证 skill

对 `my-zephyr-debug-on-board`，建议放在 Phase 2 build 成功与 Phase 3 flash 之间：

```text
build 成功 → snapshot → 记录待烧录 ELF 哈希
           → 原有 flash/run/UART 采集 → 运行结果引用同一 ELF 身份
```

snapshot 不替代 flash、UART、唤醒或功耗测试。实际写入的是 `.bin`、签名或加密镜像时，
额外记录该文件身份及与 ELF 的生成关系；ELF 哈希本身不能证明板上运行的就是它。
调试期间每次真正 rebuild 后都按相同流程生成新快照。

这些是建议的插入位置；全局 skill 尚未更新。引用旧 skill 时，基线操作仍遵守本项目
隔离源码规则，即使旧模板出现 stash 重试，也应采用隔离目录完成比较。

### 5.3 可复制到 skill 的调用规范

下面是指令片段，不是已经安装的独立 skill：

> **触发条件**：本任务对 Zephyr 驱动、DTS、overlay 或配置执行了真实构建，且需要交付 review。
>
> 1. 明确实际源码绝对路径、build 目录、board/application、review scope 和可选旧快照。
>    完成条件：cache 身份与目标一致，每个 build 独立，scope 参数明确。
> 2. 对已配置 build，用 Build Lens `record-build` 包装原定的真实构建 argv。
>    空目录先配置；保留原构建日志、退出码和 receipt。完成条件：本次构建状态已知，
>    或明确记录进程/包装失败。
> 3. 仅在构建成功后提取到新的输出目录，并执行 `verify`。
>    完成条件：提取和检查成功，或分别记录提取失败/过期；保留上一份成功结果。
> 4. 读取 correspondence、workspace_match、baseline 状态和覆盖限制。
>    完成条件：结果没有把未验证、候选关联或静态字段未变提升成更强结论。
> 5. 在交付中列出每个 board/build 的构建结果、preview 状态、snapshot 绝对路径、
>    时间与 ELF 哈希，并说明如何在编辑器选择它。板级验证另附运行证据。
>    完成条件：用户能唯一定位本次结果并确认它属于哪个 build。

## 6. Twister、sysbuild 和多 board

| 情况 | 接入方式与限制 |
| --- | --- |
| 多 board / 多配置 | 独立 build 和 attempt 路径；交付清单逐项列出，不静默替换 |
| Twister | 一个命令有多个实例；不能用某个单独 build 的 receipt 覆盖整场构建 |
| Twister 现阶段 | 成功后逐实例提取可读结果；没有逐实例前后记录就保持未验证身份 |
| Twister 后续 | 在实例构建生命周期接入逐实例记录与提取，需要单独实现及验证 |
| sysbuild | 选择实际 image/domain 的 build，确认其中有 cache、ELF、EDT 和编译参数 |
| bootloader / 多镜像 | 每镜像独立身份和证据；顶层成功不等于每个 child 的单独回执 |

第一版配方针对一个普通 Zephyr image。sysbuild 的域配置和编译由顶层协调时，
不能机械地在任意 child 目录运行 `cmake --build` 来代替原有流程。

## 7. 失败、过期和发布策略

| 事件 | 本次应如何交付 |
| --- | --- |
| 构建失败，旧 ELF 仍存在 | 保留旧快照，标明不代表当前修改；交付失败 attempt |
| 构建成功，提取失败 | BUILD passed / PREVIEW failed，保留日志，不提升旧快照 |
| 提取中源码/ELF 改变 | 提取拒绝；待状态稳定再提取，不为此自动全量构建 |
| 提取后源码/配置变化 | `verify` 标记 stale；Hover 编辑事件使旧映射失效 |
| staged 与工作树不同 | 展示范围不一致；工作树构建不能冒充 staged 构建 |
| 无旧快照 | 当前结果可看，comparison unavailable |
| 编译器或依赖清单不完整 | 保留限制，降低一致性/关联结论 |
| 重新选择 snapshot | 不构建；重新查询后使用新选择 |

当前 `live_status` 可以读取 snapshot 保存的 `receipt_path`，发现该路径后来写入失败回执；
CLI verify/serve 可以返回 `latest_build_attempt`。但是，上面的不可变 attempt 配方不会
把新失败写到旧 snapshot 的 receipt_path，而且当前 Hover 查询用的是核心 `verify`，
详情新鲜度文案也没有完整呈现 `latest_build_attempt`。因此不能依赖 UI 自动显示所有失败。
第一版需要 Agent 明确报告最新失败，并保留上次成功快照的历史身份。

下一阶段建议增加每个 build 的 **attempt index**：独立保存 `latest_attempt` 和
`last_successful_snapshot`，失败只更新前者，成功提取并验证后才更新后者。
更新使用原子替换；消费者核验 build 身份和快照 ID。插件随后提供“发现/选择该 build 最新结果”，
保留显式快照锁定。这比直接覆盖一个固定 `snapshot.json` 更容易审计。
这些 index、自动发现及发布命令当前尚未实现。

## 8. west、CMake、skill、MCP 应该如何分工

### 8.1 优先级建议

| 方式 | 价值 | 当前建议 |
| --- | --- | --- |
| skill 中显式调用现有 CLI | 接入成本低；保留范围与失败分支 | 先采用本文配方 |
| 统一构建编排入口 | 统一配置/记录/构建/提取/发布，减少 Agent 漏步骤 | 下一阶段优先实现 |
| west extension | 用户熟悉，能被 Agent、CI、手动工作流共用 | 作为统一入口的薄 adapter |
| CMake POST_BUILD | 链接后自动导出基本结构 | 可选辅助；不独自承担完整 review 证据链 |
| MCP tool | 参数和结构化结果更明确，便于多个 Agent 宿主调用 | 复用同一核心/编排，按需求追加 |
| shell 命令识别 hook | 可能减少提示操作 | 只作提醒或补充，不作为唯一机制 |

west 官方允许通过 `WestCommand`、`west-commands.yml` 和 manifest 注册自定义命令，
不必修改 west 内部。项目当前没有注册 Build Lens 命令。
后续可设计 `west build-lens build ...` 与 `west build-lens extract ...`，
但这里的名字是候选接口，当前不能执行，也不意味着已经得到 Zephyr 上游接纳。

统一入口应接收明确的源码/build/scope/基线与真实 build argv，返回结构化状态和产物路径。
开发 skill、板级验证 skill、west adapter 和 MCP 都调用它，避免各自实现一套 receipt 规则。
Agent 的权限来自任务授权和宿主机制；包装器不增加烧录、发布或工作区重置等动作。

### 8.2 为什么不只加一个 POST_BUILD

CMake 的 `add_custom_command(TARGET ... POST_BUILD)` 只有目标实际被构建时才执行；
目标已经完成的 no-op build 不会触发它。仅在链接后提取也缺少构建前输入观察、
review scope、staged 目标、失败尝试和不可变报告发布信息。

Zephyr 还有分阶段链接和 sysbuild；应确认每个 image 的最终 ELF 目标，
不把一个任意 target 当成通用 hook。报告生成失败是否使固件构建失败也应由产品策略明确：
推荐构建结果与 preview 结果分别返回，而不是悄悄吞掉错误。

因此适合采用外层编排建立完整证据链，必要时再提供显式的构建 target 导出原始结构。
构建图不应依赖随 review 切换的 patch/基线去决定固件内容。

## 9. 接入后的验收清单

这份清单是后续自动化接入的验收条件，不代表本次已经执行新固件构建。

| 用例 | 通过条件 |
| --- | --- |
| 已配置增量 build | 一次真实构建；receipt 对应同一 build/ELF；成功后生成快照 |
| 空目录首次 build | 明确配置阶段；依赖发现不足如实呈现，流程不崩溃/伪装 verified |
| no-op build / 新 scope | 不强迫重新链接；能保存新的 review 关联范围 |
| 编译失败 | 失败 attempt 可定位，旧成功快照内容不被覆盖 |
| 提取/报告失败 | build 和 preview 状态分离，部分目录不发布为当前成功结果 |
| 源码后改、ELF 被替换 | `verify` 检出，旧源码高亮不继续当作精确映射 |
| staged 混有 unstaged | 明确 mismatch，不冒充 index 产物 |
| 多 board / image | 用户能唯一选择；receipt 和快照不跨 build 混用 |
| 缺少 baseline | 明确 unavailable，字段不全被说成新增 |
| Twister / sysbuild | 每实例/域身份明确；顶层回执不冒充单实例记录 |
| 编辑器消费 | 选择新结果后，宏/DTS 预览显示同一 snapshot ID 和 build 身份 |

## 10. 公开资料与源码依据

- 当前命令和状态逻辑：[cli.py](../../src/zephyr_build_lens/cli.py)、[evidence.py](../../src/zephyr_build_lens/evidence.py)。
- 当前编辑器选择和展示：[extensions/vscode/src/query.js](../../extensions/vscode/src/query.js)、[extensions/vscode/src/extension.js](../../extensions/vscode/src/extension.js)。
- [Zephyr west extensions](https://docs.zephyrproject.org/latest/develop/west/extensions.html)：注册扩展命令。
- [Zephyr Building, Flashing and Debugging](https://docs.zephyrproject.org/latest/develop/west/build-flash-debug.html)：构建和多 domain。
- 本地 `scripts/west_commands/build.py` 的 `--cmake-only` 参数：只进行配置阶段。
- [CMake add_custom_command](https://cmake.org/cmake/help/latest/command/add_custom_command.html)：build event 不在 no-op 时执行。
- [OpenAI Build skills](https://learn.chatgpt.com/docs/build-skills)：skill 可以携带流程指令和脚本。
- [OpenAI MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)：结构化工具连接，不据此推断编辑器选区 API。


构建集成更新：26.0.0 的一次启用、普通 west build 自动快照与撤销流程见
[外置构建集成](BUILD-INTEGRATION.zh-CN.md)。该流程不修改官方 west build。
