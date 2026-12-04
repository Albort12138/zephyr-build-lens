<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# 普通 west build 自动生成快照

Zephyr Build Lens 26.0.0 提供外置 Zephyr 模块和 VS Code 初始化命令。它不修改官方
`west build`、Zephyr 源码、应用 CMakeLists.txt 或 Agent skill。构建集成独立于编辑器运行。

## 快速使用

1. 安装 universal VSIX，打开实际 Zephyr 源码 worktree。
2. 必要时执行 `Zephyr Build Lens: Choose Python Interpreter…`，选择安装了 west、pyelftools
   的 Zephyr Python 3.12+ 环境。Windows 通常选择虚拟环境的 `Scripts/python.exe`。
3. 执行 `Zephyr Build Lens: Enable Build Integration…`。选择实际的 west workspace
   （包含 `.west` 的目录）。启用范围是整个 west workspace，可以包含多个源码 worktree。
4. 选择接入已有 build directory，或者只为后续构建启用。接入已有目录时只运行
   `west build --cmake-only`，不执行编译和链接；不需要手工首次完整构建。
5. 让 Agent 使用普通 `west build` 编译。独立 worktree 仍需正确设置 `ZEPHYR_BASE`。
6. 在同一源码的 Changes 修改侧选中宏或 DTS node，执行 Inspect Build Output。
   插件从构建索引读取快照，不需要再次选择 JSON 文件。多个 build 时，执行
   `Zephyr Build Lens: Choose Integrated Build…` 明确选择 board/build。

## 选择已有构建目录

已有 build directory 是 `west build -d` 使用的输出目录，必须直接包含 `CMakeCache.txt`，
而且缓存中的 `ZEPHYR_BASE` 必须对应当前源码 worktree。Twister 的顶层输出目录或 sysbuild
父目录不一定是 Zephyr 镜像目录；请选择具体测试用例或 image/domain 的输出目录。

报告目录和构建目录有不同用途：`Choose Build Snapshot…` 读取保存的 `snapshot.json`；
`Enable Build Integration…` 接入实际构建规则。26.0.0 在选中报告目录时，会读取该目录或
其直接子目录中的 `snapshot.json`，从中提取 build 路径，再核对实际缓存与源码身份。
候选项展示 board、build 路径和引用它的 snapshot；即使只有一个候选，也需要明确选择。
同一实际 build 的重复引用会合并。取消选择不会调用 Python 后端或保存路由。

扫描只检查按名称排序的前 64 个直接子目录，每个 snapshot 上限为 64 MiB，不递归搜索
整个构建树。缓存已删除、源码不匹配或格式无效的快照不会成为候选；没有可用候选时，
提示选择真正的 build 目录，或选择 `Enable for future builds`。CLI 不做交互式报告解析，
`--build-dir` 仍必须指定实际构建目录；省略它即可只登记后续构建。
这一步核对路径与缓存身份，不证明旧 snapshot 仍对应当前源码，预览的新鲜度仍由 verify 判断。

本集成的默认且明确记录的 review 范围是 `uncommitted`：当前 HEAD 对工作区的未提交修改。
除已跟踪文件的 git diff 外，review_range 还显式收集未忽略的未跟踪文件并生成新增 patch。
这不等于这些文件一定参与了本次构建；构建输入身份另行记录。staged、branch、commit、patch
仍通过独立 CLI 显式提取，不会被默认为上述范围，也不会被自动构建快照覆盖。

手动 Choose Build Snapshot 继续适用于历史产物。固定设置 `devicePreview.snapshot` 优先级最高，
其次是手动选择的快照，再其次是已启用的构建索引。启用集成和选择已接入构建会清除旧的手动
workspaceState 选择，不会更改固定设置；要使用自动快照，应自行清空固定路径。

## 初始化修改了什么

- `.west/config`：合并 `build.cmake-args`，追加独立命名的 `zephyr_build_lens` 模块。
  保留已有参数以及 EXTRA_ZEPHYR_MODULES、ZEPHYR_EXTRA_MODULES 的路径，不设置 ZEPHYR_MODULES。
- `.west/build-lens/runtime/<内容标识>/`：保存 Python 核心、CMake 模块、所选解释器与工作区身份。
  路径独立于 VS Code 扩展安装目录，更新或卸载 VSIX 不会使现有构建引用突然失效。
- `.west/build-lens/registration.json`：记录启用状态、模块版本路径、已接入构建与配置备份。
- 已选 build 的 CMakeCache 与构建规则：仅重新配置，保留该 build 原有的额外模块。

西文路径、引号由 argv/CMake list 处理，不通过 shell 执行拼接的命令。原始配置文件先保存备份。
启用可重复执行，不重复加入模块。更新模块后，已有且未重新配置的 build 仍使用缓存中的旧版本；
对它再次执行启用并选择该 build 即可更新。

## 构建图与证据

模块通过 CMake DEFER 在应用完成配置后获取 Zephyr 的最终 ELF target，并增加两个 target：

1. `build_lens_inputs`：作为 zephyr_interface 与最终 ELF 的依赖，在依赖它的编译前记录可观察
   输入的内容哈希，写入 build-lens/status.json。
2. `build_lens_snapshot`：默认 ALL target，依赖最终 ELF 完成后调用提取器。无代码变化的普通
   build 也会运行；若保存的输入、ELF 和 review 范围相同，则复用既有不可变快照。

没有第二次完整构建，没有保存源码后自动编译，也没有识别 shell 命令文本。
模块依赖当前 Zephyr 的 zephyr_interface 和 logical_target_for_zephyr_elf 布局；不兼容时 CMake
明确报错。已安装模块不适用于任意旧 Zephyr 版本，需验证相应版本。

每份新快照保存在 `<build>/build-lens/snapshots/<时间和标识>/`，包含 snapshot.json、改动关联、
review.patch、HTML 和 Markdown 报告。latest.json 和工作区 index.json 只在提取完整成功后更新。
多个 build 并发更新索引时使用独占锁；中断遗留锁会明确报错，不会直接删除可能正在使用的锁。

构建图记录的范围是“最终 ELF 的依赖已完成”。它不观察整个 west 命令或整个 sysbuild 的退出码。
`recorded_build_graph_observed_inputs_match` 表示构建前后已观察输入稳定，且提取时与记录匹配。
初次构建中新发现的头文件或无法确认的输入，会保守地保留未验证状态；输入记录并非密闭构建证明。
宏预处理来自当前源码，静态字段来自 ELF；data 是镜像初始值，不是运行时 RAM。

未提供明确的基线快照时显示“无可用基线”，不自动把上一份任意构建冒充 diff 修改前的基线。
源码、review 范围或构建产物后续变化，verify 与重新查询会显示 stale。

## 失败与撤销

编译/链接失败时，快照 target 不会发布新结果，上一份快照和索引继续保留。状态会停留在
`started_or_unfinished`，预览提示可能仍在构建或构建已经失败，当前显示上一份结果。
无法只靠该模块区分终端命令失败与仍在运行；需要准确退出码时继续使用独立 record-build。
提取失败会使本次构建命令返回失败，status.json 记录 snapshot_failed，保留上一份完整结果。

执行 `Zephyr Build Lens: Disable Build Integration…` 会从 west 本地参数中移除自己的模块路径，
保留其他设置和后续用户新增的参数，并对登记过且仍存在的 build 执行仅 CMake 配置以撤销 target。
其他 VS Code 窗口可能还保存着同一 west workspace 的登记项；索引中的快照仍可作为历史证据查看。
如果某个 build 重新配置失败，会明确报错；不能把该 build 当成已成功撤销。已保存快照和稳定 runtime
不会被删除。卸载 VSIX 本身不会撤销工作区的构建集成，应先执行停用。

## 命令行和团队

插件调用的实际入口可用于无编辑器环境：

```sh
python /absolute/tool/build_integration.py enable \
  --source /absolute/zephyr-worktree \
  --workspace /absolute/west-workspace \
  --build-dir /absolute/existing-build
```

省略 --build-dir 只登记后续构建。disable 使用相同的 --source、--workspace。
不要复制别人的带绝对路径 runtime 或 snapshot 作为本机配置；在本机执行初始化。
团队 manifest 的模块发布仍需独立仓库、版本与依赖交付，本版不冒充已发布的 west 项目。
