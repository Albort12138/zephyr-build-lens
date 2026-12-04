<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# 插件生成、调试与打包

版本为 26.0.0。当前项目是独立源码仓库；插件目录、Python 包和构建运行时各有明确布局。
本地打包不会上传代码、创建 GitHub Release 或发布 Marketplace。

## 1. 先理解三个环境

| 环境 | 执行什么 | 需要什么 |
|---|---|---|
| VS Code Extension Host | JavaScript 交互、选区、启动子进程、Hover | VS Code 自带 Node.js 和 vscode 模块 |
| Python 子进程 | ELF/DWARF、DTS、Git 范围、预处理追踪 | Python 3.12+、pyelftools，集成时还需 west |
| Webview 或 macOS 小窗 | 展示模型和处理有限交互 | VS Code Webview，或 macOS 系统框架 |

安装插件的人不需要安装开发用 npm 依赖。Python、Zephyr 源码和 SDK 没有打入 VSIX。
本项目没有 TypeScript 编译步骤；JS 源码直接交给 Extension Host 执行。

## 2. 源码目录

```text
src/zephyr_build_lens/          Python 包与 CLI
  resources/template.html      导出报告模板
  zephyr/                     CMake 模块资源
extensions/vscode/
  package.json                 插件身份、入口、菜单、设置
  src/*.js                    插件实现
  l10n/                       运行时翻译
  package.nls*.json             插件清单翻译
  assets/                     原创图标
native/macos/                  小窗源码和构建脚本
tests/python/                  Python 测试
tests/vscode/                  JS 单元测试
tests/host/                    显式运行的宿主探针
tools/package_extension.py     VSIX 组装入口
```

`extensions/vscode/package.json` 的 `main` 为 `./src/extension.js`。它相对于插件根目录解析，
不相对于用户正在查看的 Zephyr 文件。`require('./query')` 则相对于当前 JS 模块解析。

## 3. 安装与测试

在仓库根目录，使用 Python 3.12+ 虚拟环境：

```sh
python -m pip install -e '.[dev]'
npm ci
python tools/test.py --portable
```

Windows PowerShell 同样可运行这些命令。激活虚拟环境时，Windows 使用
`.venv\Scripts\Activate.ps1`，macOS/Linux 使用 `source .venv/bin/activate`。
也可直接使用相应虚拟环境里的 python，不依赖激活脚本。

完整测试明确提供 Zephyr 和能生成 ELF 的 GCC：

```sh
python tools/test.py --compiler /path/to/arm-zephyr-eabi-gcc --zephyr /path/to/zephyr
```

便携测试不需要编译器；完整测试包含真实 ELF、预处理器和 dtlib 的案例。
macOS 上名为 gcc 的程序可能是 Apple Clang，Windows MinGW 通常生成 PE，都不能代替 ELF 工具链。

根目录 `.vscode/launch.json` 提供 F5 Extension Host 调试配置。它加载 `extensions/vscode`。
源码插件调用 `src/zephyr_build_lens/cli.py`；完整依赖仍由所选 Python 环境提供。

## 4. 一个 VSIX 如何生成

```mermaid
flowchart LR
  A[插件 src / manifest / l10n / assets] --> S[临时插件目录]
  B[Python 包及 HTML / CMake 资源] --> S
  C[Swift 源码] --> D[arm64 与 x86_64 编译]
  D --> E[lipo 合并与本地签名]
  E --> S
  S --> V[官方 vsce package]
  V --> Z[解包检查 manifest / 资源 / 可执行权限]
  Z --> O[universal VSIX]
```

在有 Xcode command-line tools 的 macOS 上：

```sh
python tools/package_extension.py --development --output dist/extension
```

脚本会从 `native/macos/Preview.swift` 构建两个架构，在临时目录组装，再调用锁定的 vsce。
小窗采用 ad-hoc 本地签名，没有 Developer ID 公证；这是当前发布条件中需要明确说明的限制。
Windows/Linux 可以使用 CI 或 macOS 已生成的双架构 helper，通过 `--native-helper` 传入。
最终仍是同一个 VSIX，macOS 功能只在显式选择时加载。

开发包保留本地 Publisher。正式包需要真实身份：

```sh
python tools/package_extension.py --publisher YOUR_PUBLISHER \
  --repository https://github.com/YOUR_OWNER/zephyr-build-lens --output dist/public
```

这是组装正式元数据，不是上传。输出目录必须不存在，避免覆盖已核验的产物。

## 5. 安装后的文件布局

```text
extension/
  package.json
  src/extension.js
  src/query.js
  core/zephyr_build_lens/cli.py
  core/zephyr_build_lens/build_integration.py
  core/zephyr_build_lens/resources/template.html
  core/zephyr_build_lens/zephyr/CMakeLists.txt
  core/zephyr_build_lens/zephyr/module.yml
  native/Zephyr Build Lens Quick Look.app/
  assets/
  l10n/
  LICENSE
  COPYRIGHT
```

`corePath()` 先查安装目录中的包，不存在时才使用仓库源码路径。
Python CLI 直接执行时将包的父目录加入 sys.path，并设置包上下文；常规安装则由 console script
或 `python -m zephyr_build_lens` 进入同一个实现。相对 import 不依赖当前 cwd。

## 6. 构建运行时布局

启用集成后，CMake 使用独立的内容寻址目录：

```text
.west/build-lens/runtime/<identity>/
  settings.json
  core/zephyr_build_lens/
  zephyr/module.yml
  zephyr/CMakeLists.txt
```

CMake 从 settings 读取解释器，调用 `core/zephyr_build_lens/build_integration.py`。
这里的文件由 Python 包资源复制产生。它不引用易被升级删除的 VS Code 插件目录。
模板和模块文件也进入运行时身份哈希。已有快照不会因为更新插件而获得新的源码一致性证明。

## 7. Python 分发与 VSIX 分发的关系

`python -m build` 生成 wheel 和源码归档。wheel 安装 Python CLI、HTML 模板和 CMake 模块；
VSIX 包含同一份 Python 源码以及编辑器和可选原生展示。两种交付不各自维护解析算法。
普通用户查看已有 build 无需编译小窗，也无需从源码打包插件。

发布前应在源码目录之外安装 wheel，再测试 CLI 和资源；也应在隔离 VS Code profile 中验证 VSIX。
公开 Provider 返回值、真正的鼠标交互和硬件运行是不同证据，测试报告必须分别说明。

发布身份和 Marketplace 操作见 [发布说明](../releasing.md)。


## 8. GitHub 自动打包与发布

- 每次 branch push、PR 和手动运行 **Test packages**，先在 Windows/Linux/macOS 测试，再在 macOS
  生成同一个 universal VSIX。下载入口为 **Actions → Test packages → 对应运行 → Artifacts**。
- 解压后安装 `extension/zephyr-build-lens-26.0.0-universal.vsix`。产物保留 30 天，附带
  `build-info.json`、`source-manifest.json` 和 `SHA256SUMS`，可以核对提交与源码内容。
- `tools/release.py bundle` 检查 VSIX/wheel/sdist 中的 Python 核心与当前源码相同，并打包 Git
  已跟踪或已暂存的源码路径。development 模式允许未提交内容并标记 dirty；release 模式拒绝。
- 正式发布使用 `.github/workflows/release.yml`。配置真实 `MARKETPLACE_PUBLISHER` 和 Marketplace
  Trusted Publishing 后，推送匹配版本的 `v*` 标签会触发正式发布。普通 push/PR 不会发布。
- 发布 job 下载并验证之前生成的同一份 VSIX，通过锁定的 `vsce 4.1.1 --oidc` 发布；不存放 PAT。
  Marketplace 成功后，再创建 GitHub Release 并上传相同文件。仓库、Publisher 尚未配置时明确失败。
- 本地检查不代表已经在 GitHub runner 或 Marketplace 验证。详细账号配置、手动演练与失败重试见
  [发布说明](../releasing.md)。这些脚本不会替你创建仓库、提交代码或推送标签。
