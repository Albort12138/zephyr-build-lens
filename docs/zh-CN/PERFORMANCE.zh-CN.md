<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Inspect 的分阶段结果与宏追踪缓存

一次 Inspect 包含两种时间：用户第一次看到可读内容的时间，以及全部校验完成的时间。
这两个时间分开测量。提前显示结果不代表当前源码已通过校验。

## 查询与显示的阶段

`extensions/vscode/src/query.js` 创建一个供 Hover 和 Details 调用的查询闭包。闭包保存进行中的
Python 请求，以及有容量限制的已完成结果。JavaScript 的闭包类似返回一个 Python
内部函数：内部函数仍可访问创建它时的局部变量。

显式 Inspect 的调用者可传入 `onPreview` 回调。查询读完 snapshot 后先调用它，再继续
探测 Python、执行 selection 命令和核对返回身份：

1. 首次查询先显示 snapshot 的 board、build directory、application、时间和身份。
   此时不声明任何设备与当前选区有关。
2. 同一 snapshot、源码内容和选区再次查询时，可以先显示上次查询结果。
   `freshness.status` 强制设为 `pending`，精度标为候选，移除上次的当前校验时间，
   宏追踪的 `tokens_match` 暂设为 `null`。函数体标记为上次预处理结果。
3. Python 查询完整结束并通过编辑器内容与 snapshot 身份检查后，替换临时卡片。
   查询失败、关闭、编辑或切换选区不会把临时结果提升为已验证结果。

临时 Hover 不提供 Details 链接；完整结果到达后恢复。Keep open 和 Close 仍可使用。
Details 直接调用时仍等待完整查询，尚未实现逐步填充 Details 面板。

内存缓存最多保存四项，总序列化数据不超过 16 MiB，单项不超过 8 MiB。
每次展示临时结果时重新反序列化，避免展示层修改缓存或上次返回的对象。
缓存键包含 snapshot 内容摘要、路径、源码内容摘要、选区、编译单元和解释器选择。
它仅用于提前展示，每次查询仍执行完整校验，不以缓存命中代替当前源码检查。

## 宏追踪缓存为什么需要两种当前预处理输出

`selection.py` 仍使用实际 `compile_commands.json`，并在查询前后调用 `verify()`。
宏追踪的普通路径包含三个编译器进程：

1. 普通预处理，取得当前实际输出的 C token。
2. directives-only 预处理，保留已确定条件分支和 include 结果中的宏定义与调用。
3. 在第二步的文本中插入追踪标记，再次预处理；移除标记后与第一步的 token 比较。

`macro_trace.py` 的缓存命中可以复用第三步及其追踪解析结果。前两步每次都重新执行。
缓存身份同时覆盖两种输出、宏定义、片段位置、编译命令、工作目录、环境摘要、
编译器文件内容和追踪实现文件内容。环境参与摘要计算，原始环境不会写入缓存文件。

仅比较最终 C token 不够。例如头文件中 `MAKE(A)` 改为 `MAKE(B)`，而 A 和 B 都展开为 0，
最终 C 可以相同，但调用参数和源码关联已经改变。当前 directives-only 文本能区分两者。
增加头文件或改变 include 搜索结果也会由当前编译器重新处理。

命中后的 `macro_trace` 包含：

```json
{
  "cache_hit": true,
  "tokens_match": true,
  "cache_validation": "identical_current_preprocessor_inputs"
}
```

这里的含义是：复用了在相同当前预处理输入上已经通过 token 校验的追踪结果。
它不代表省略了 snapshot 校验，也不代表在目标板上验证了运行行为。

## 存储与失败行为

缓存位于 `<build>/build-lens/cache/macro-trace/`，不属于不可变 snapshot。
同一源码和宏复用一个存储位置，最多八项、总计 64 MiB、单项最多 32 MiB。
临时文件使用唯一名称，完成后通过 rename 发布，以减少并发进程读到不完整文件的机会。
缓存损坏、不可写或不可用时重新追踪；编译器失败和 token 校验失败仍然报告错误。
时间戳只用于缓存淘汰顺序，不用于判断源码或构建一致性。

删除此缓存目录不会损坏 snapshot。下一次 Inspect 会重新计算追踪结果。
不同 build directory 各自保存缓存；不同 snapshot 的对象与字段仍由各自结果提供。

## 验证与后续范围

`test_trace_cache.py` 使用真实 GCC 验证重复命中、头文件参数变化、字段值变化、
编译选项与环境变化、损坏及不可写缓存。JavaScript 测试覆盖临时状态、完整重新校验、
源码和 snapshot 切换、取消与迟到结果。

性能报告应同时记录首次内容、首次字段、完整查询耗时、编译器调用数与完整校验次数。
适配层计时不包括 VS Code 原生 Hover 的排版和绘制，不能直接宣称为用户看到窗口的时间。
完整输入校验与 Git review 范围检查仍然执行两次。拆分校验状态、构建时公共索引、
Details 面板分阶段展示和更广的编译器上下文复用属于后续优化范围。
