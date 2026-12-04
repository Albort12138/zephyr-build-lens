<!-- SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com> -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# 会 Python 的开发者怎样阅读本项目的 JavaScript

目标是读懂当前代码，不要求先完成一门前端课程。
所有语法示例均来自当前写法或其等价简化；Python 对照只用于帮助理解，不表示两种语言完全相同。

## 1. 先区分运行环境

| 环境 | 代码 | 能做什么 |
|---|---|---|
| VS Code 扩展宿主中的 Node.js | `extension.js`、`query.js`、`hover.js` 等 | 访问 `vscode`、文件系统、子进程 |
| Webview 的浏览器 JavaScript | `panel.js`，以及注入的纯函数 | 操作 DOM、接收/发送消息；没有 Node 的 `require/fs` |
| 独立 Python 子进程 | `cli.py`、`build_integration.py` | 执行解析与构建配置逻辑，通过 JSON 通信 |

Node 和浏览器使用同一门 JS 语言，但提供的运行时能力不同。
`document` 是浏览器提供的对象，`process` 是 Node 提供的对象；`vscode` 是宿主提供的模块。
不能把某个浏览器函数里正常使用的 `document` 搬进 `query.js` 后期待它仍存在。
详情见 [VS Code Webview 官方文档](https://code.visualstudio.com/api/extension-guides/webview)。

## 2. 模块导入：require 与 module.exports

```js
const fs = require('node:fs/promises');
const { resolveRuntime } = require('./runtime');
```

第一行加载 Node 内置文件模块，返回一个对象，绑定到变量 `fs`。
第二行加载相对路径 `runtime.js`，从其导出对象取出 `resolveRuntime` 属性。

可以拆成：

```js
const runtimeModule = require('./runtime');
const resolveRuntime = runtimeModule.resolveRuntime;
```

粗略对应 Python：

```python
from runtime import resolve_runtime
```

导出端是：

```js
module.exports = { inspectPython, resolveRuntime };
```

这里是对象属性的简写，等价于：

```js
module.exports = {
  inspectPython: inspectPython,
  resolveRuntime: resolveRuntime,
};
```

本项目是 CommonJS JS，没有 TypeScript 类型声明，也没有使用 ES module 的 `import/export`。
`require('vscode')` 由 VS Code 扩展宿主解析，普通 `node extension.js` 不会获得这个宿主能力。
[Node CommonJS 文档](https://nodejs.org/api/modules.html) 解释模块包装、缓存和 `__dirname`。

`__dirname` 指当前模块文件所在目录，类似 Python 的 `Path(__file__).resolve().parent`。
它不是终端当前目录 `process.cwd()`。安装后用它定位 `core/zephyr_build_lens/cli.py`，可避免用户 cwd 不同造成错误。

## 3. const、let 与对象可变性

```js
const args = ['selection'];
args.push('--snapshot');        // 合法：修改数组内容
// args = [];                  // 不合法：不能重新给 const 变量赋值
let snapshotPath;
snapshotPath = '/a/snapshot.json';
```

`const` 固定的是绑定，不会把数组或对象冻结。`let` 允许重新赋值。
两者都以 `{ ... }` 块为作用域。当前代码优先 const，需要重赋值才用 let，不使用历史 var 写法。

Python 没有直接对应的 const 关键字；不要把它误当成 C 的 `const struct` 深层只读保证。

## 4. Object、Array、Map、Set 与 Python 的对应

```js
const request = { file: '/driver.c', start: 10 };   // 普通对象，近似 dict
const entries = [request];                        // 数组，近似 list
const records = new Map();                        // 显式映射，可用任意键
const allowed = new Set(['/driver.c']);           // 集合
records.set('token', request);
records.get('token');
allowed.has('/driver.c');
```

对象常用于 JSON 数据；Map 常用于运行时索引。`JSON.stringify(new Map())` 通常得到 `{}`，
不会自动序列化键值对；需要先转成普通对象或数组。本项目 snapshot 的 JSON 模型使用普通对象。

| JS | Python 近似写法 |
|---|---|
| `Object.keys(obj)` | `list(d.keys())` |
| `Object.values(obj)` | `list(d.values())` |
| `Object.entries(obj)` | `list(d.items())` |
| `Object.fromEntries(pairs)` | `dict(pairs)` |
| `array.includes(x)` | `x in sequence` |
| `map.has(key)` | `key in mapping` |
| `map.delete(key)` | `del mapping[key]`，但缺失时不抛同类异常 |
| `new Set(values)` | `set(values)` |
| `map.keys().next().value` | `next(iter(mapping))`；空集合时 JS 返回 undefined |

JS 的 `key in obj` 检查对象属性，包括原型链；它不是 Python 中普遍适用的容器成员运算。

## 5. 解构：在参数或赋值时取出字段

在 `query.js`：

```js
function createSelectionQuery({ vscode, context, exec, corePath, readSnapshot }) {
  // ...
}
```

它只接收一个对象参数，并从中取出五个命名属性。等价简化：

```js
function createSelectionQuery(dependencies) {
  const vscode = dependencies.vscode;
  const context = dependencies.context;
  const exec = dependencies.exec;
  // ...
}
```

Python 可以写成接收 dict 后分别读取，但 JS 并不是自动支持 Python 的关键字参数。
调用端实际传入的是一个对象字面量：

```js
createSelectionQuery({ vscode, context, exec, corePath, readSnapshot });
```

再看完整请求参数中的困难部分：

```js
function query(document, selection,
  { interactive = false, snapshotPath: explicitSnapshot } = {}) {
  return { interactive, explicitSnapshot };
}
```

把它拆成三件事：

1. 调用者可以省略整个 options 参数，此时使用 `{}`。
2. 从 options 取 `interactive`；缺失或为 undefined 时默认 false。
3. 从 options 取 `snapshotPath`，但在函数内部把它命名为 `explicitSnapshot`。

冒号左边是外部字段名，右边是本地变量名，不是类型标注。
默认值不会替换显式的 null。详见 [MDN 解构](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/Destructuring)。

## 6. 箭头函数：=>

```js
const current = () => lastPreview?.model === model;
const ids = devices.map(device => device.id);
```

第一行定义一个无参数函数，返回比较结果；此时没有执行比较，调用 `current()` 才会执行。
第二行把函数交给 map，map 对每个元素调用一次，收集返回值。
Python 近似：

```python
current = lambda: last_preview.model is model
ids = [device['id'] for device in devices]
```

对象比较的细节不是完全等同，但此处 JS 对象的 `===` 表示是否同一对象引用，适合识别当前 model。

有花括号的箭头函数需要显式 return：

```js
const getId = device => device.id;
const getIdAgain = device => { return device.id; };
const wrong = device => { device.id; };  // 返回 undefined
const makeItem = device => ({ label: device.id }); // 返回对象要用括号消除歧义
```

箭头函数捕获外层的 `this`，而普通 `function` 的 `this` 由调用方式决定。
项目中 `panel.js` 的 JSON replacer 特意使用普通 function：

```js
JSON.stringify(value, function(key, child) {
  return key === 'value' && this.kind === 'scalar' ? (this.value_hex ?? child) : child;
}, 2);
```

这里 JSON.stringify 将 `this` 设为当前属性所属对象，才可以读取它的 kind/value_hex。
换成箭头函数会改变语义，所以不能只为统一外观就全改成 `=>`。

## 7. 三元表达式和模板字符串

```js
const title = interactive ? 'Inspect' : 'Hover';
const label = `Build: ${snapshot.build.board}`;
```

分别近似 Python：

```python
title = 'Inspect' if interactive else 'Hover'
label = f"Build: {snapshot['build']['board']}"
```

JS 模板字符串用反引号，可跨行，`${...}` 中可以放表达式。
`render.js` 用它生成 HTML；`hover-content.js` 主要生成 Markdown。
它们生成不同格式，不能用同一套转义函数混用。

## 8. 可选链、空值合并和逻辑或

```js
const name = editor?.document?.uri?.fsPath;
const text = value ?? '';
const snapshot = explicit || configured || saved;
```

`?.`：左边为 null/undefined 时返回 undefined，避免访问不存在对象时报错。
它只处理空对象，不会吞掉任意异常。

`??`：仅左边为 null/undefined 时使用右边，保留 0、false、空字符串。
`||`：左边为假值时使用右边。常见假值包括 `false`、`0`、`''`、`null`、`undefined`、`NaN`。

与 Python 差别很重要：**JS 的空数组 `[]` 和空对象 `{}` 都是真值**。
因此检查数组是否为空必须看 `.length`，不能写成 Python 风格的 `if (items)`。

在 query 路由中空路径字符串有“未设置”的含义，所以代码使用 `||`；
显示整数 0 时需要保留它，所以格式化代码常使用 `??`。

## 9. null、undefined、严格相等

`undefined` 通常表示没有赋值、没有该属性或没有 return 值。
`null` 通常表示调用者有意传递的空值，两者不同。
本项目中自动发现快照时，null 表示用户取消选择，undefined 表示没有发现路由。
前者应停止，不应该继续弹出文件选择器。

使用 `===` / `!==` 避免自动类型转换：

```js
0 === false;       // false
null === undefined; // false
```

对象的 `===` 比较引用，通常不是 Python dict/list 的内容相等。
内容比较需要明确规则；本项目使用 JSON 内容摘要或测试库的 deepEqual，而不是对对象直接 `===`。

## 10. ...：展开与剩余参数

```js
const env = { ...process.env, PYTHONUTF8: '1' };
const args = [...existingArgs, '--node-path', selectedPath];
function translate(message, ...args) { /* ... */ }
```

第一行近似 `{**os.environ, 'PYTHONUTF8': '1'}`，后面的同名属性覆盖前面。
第二行近似 `[*existing_args, '--node-path', selected_path]`。
第三行收集剩余位置参数，近似 Python 的 `*args`。

展开对象是浅拷贝，内部嵌套对象仍共享引用。修改 `env` 顶层不修改 process.env，
但不能据此推断所有使用展开运算符得到的数据都是完全独立的深拷贝。

## 11. Promise、async、await

Node 读取文件、运行子进程通常以异步方式完成。Promise 表示未来成功或失败的结果。

```js
async function readSnapshot(filename) {
  const text = await fs.readFile(filename, 'utf8');
  return JSON.parse(text);
}
```

调用 `readSnapshot()` 得到 Promise；`await` 获取成功结果，失败则像异常一样抛出。
`async` 函数始终返回 Promise，即使代码写的是 `return 3`。

与 Python asyncio 对照时要谨慎：调用 Python `async def` 通常先得到未运行的 coroutine；
调用 JS async 函数则会立即开始执行，直到遇到第一个异步等待点。两者不宜逐字类比。

```js
try {
  const snapshot = await readSnapshot(filename);
} catch (error) {
  // 处理读取或 JSON 解析错误
} finally {
  // 无论成功失败都恢复状态或释放资源
}
```

`await` 暂停的是这个异步函数后续的执行，不会保证编辑器不再处理别的事件。
因此 query 开始前和结束后都计算 documentHash；extension.js 也用 current() 防止迟到结果覆盖新面板。
这不是多线程数据锁，而是事件交错时的状态一致性检查。
[MDN async function](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/async_function) 解释该语言机制。

不要这样等待一组异步操作：

```js
items.forEach(async item => { await work(item); }); // forEach 不收集/等待 Promise
```

需要顺序时使用 `for (const item of items) { await work(item); }`；
只有独立且允许并行的任务才适合 `await Promise.all(items.map(work))`。
配置写入、同一 build 的重新配置与构建应保持顺序。

## 12. 回调、闭包与事件驱动

在 Python CLI 中，main 顺序分发一次请求。VS Code 扩展则先注册事件处理函数，稍后反复调用。

```js
vscode.commands.registerCommand('devicePreview.previewSelection', async () => {
  const editor = vscode.window.activeTextEditor;
  // 执行一次选区查询
});
```

`registerCommand()` 正在执行，但传入的 async 函数体尚未因这次注册而执行。
用户点击菜单或 executeCommand 调用命令后，它才运行。

闭包是函数保留对外层变量的访问：

```js
function createSelectionQuery({ exec, corePath }) {
  return async function query(document, selection) {
    // 可继续使用外层传进来的 exec/corePath
  };
}
```

这与 Python 在函数内定义另一个函数并返回它相似。它让 Hover/Details 共用同一套查询规则，
也让测试可以传入假的 exec，而不必真的启动完整 VS Code。
闭包不是把变量当前值全部复制下来：引用的变量以后可能改变，理解这点才能看懂 current()/lastPreview。

## 13. Disposable、subscriptions 与资源生命周期

```js
const subscription = vscode.window.onDidChangeTextEditorSelection(handler);
context.subscriptions.push(subscription);
```

注册函数通常返回一个具有 `.dispose()` 的对象，用于取消注册。
可类比 Python 中需要 close 的文件/订阅，但不会在普通 JS 块结束时自动关闭。
context.subscriptions 在扩展结束时统一清理；单个面板切换模型还需要提前调用 releasePreview。

`setInterval()` 创建的 timer 不会因为创建它的函数 return 就停止，必须 clearInterval。
忘记释放监听器会导致一个光标事件触发多次、旧面板被更新、关闭后仍启动 Python 查询。

## 14. 子进程与 JSON：JS 调 Python 的桥

`extension.js` 把回调风格 execFile 包装为 Promise 风格：

```js
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const result = await exec(python, [cli, 'verify', snapshotPath], options);
const state = JSON.parse(result.stdout);
```

对应 Python 的概念是 `subprocess.run([python, cli, ...], capture_output=True)`，
但 Node 这边 await 等待异步完成。变量名 exec 只是别名，底层仍是 execFile，不是 shell exec。
路径和参数通过数组传递，空格不需要自己拼 shell 引号。

正常结果在 stdout 输出 JSON，诊断在 stderr。非零退出会使 Promise reject。
verify 的退出码 2 是已定义的 stale 状态，所以 extension.js 会从被拒绝结果的 stdout 继续解析状态。
不能把所有非零退出都概括成“程序崩溃”。

## 15. 数组处理和 for...of

```js
const candidates = devices
  .filter(device => device.node)
  .map(device => ({ label: device.node.path, description: device.state }));
```

等价意图：

```python
candidates = [
    {'label': device['node']['path'], 'description': device['state']}
    for device in devices if device.get('node')
]
```

`.find()` 返回第一个匹配元素或 undefined；`.some()` 返回是否存在；`.every()` 返回是否全部满足。
`.slice(a, b)` 返回新数组，b 不包含在内；`.sort()` 会原地修改数组，数字排序通常需要比较函数。

```js
for (const device of devices) { /* 遍历值 */ }
for (const [name, value] of Object.entries(fields)) { /* 遍历键值对 */ }
```

不要用 `for...in` 代替遍历数组值，它遍历的是属性键。

## 16. 正则与字符串：需要认识的最低范围

```js
/^\s*#\s*define\s+([A-Za-z_]\w*)/.exec(line);
text.replace(/[&<>"']/g, replacement);
```

`/.../` 是正则字面量，g 表示全局匹配。`.exec()` 返回匹配数组或 null，捕获组从索引 1 开始。
这近似 Python 的 re.match/re.sub，但返回对象和标志不同。
本项目对宏/节点做的是有范围的识别，不能因为出现正则就误认为它实现了完整 C 或 DTS 编译器。

`replace` 的替换函数也是回调。HTML 转义处理 `<>&`，Markdown 转义处理其标记字符，
JSON 序列化处理数据编码；三者解决的问题不同。

## 17. 浏览器 DOM 与消息桥

`panel.js` 中：

```js
const $ = id => document.getElementById(id);
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  // 根据 button.dataset 的字段分派动作
});
```

DOM 是 HTML 的对象树。`dataset.source` 对应 HTML 中的 `data-source` 属性。
`closest('button')` 从点击元素向上找按钮，因此点击按钮内部的图标也能触发同一处理逻辑。
使用父层事件代理后，重新 innerHTML 渲染的按钮不需要逐个重新绑定 listener。

页面不能直接调用 Node 文件系统，所以发送消息：

```js
vscode.postMessage({ type: 'source', path: button.dataset.source, line: 10 });
```

扩展宿主使用 `webview.onDidReceiveMessage()` 接收，再验证路径是否属于该模型允许的 source 集合。
宿主反向发送 `source-selection`，页面验证 snapshot ID 后才高亮。
它是两个运行环境间的数据协议，不是共享 JS 全局变量。

## 18. 一段真实代码的完整翻译

```js
const nodes = snapshot.devices.filter(device => device.node).map(device => ({
  label: device.node.path,
  description: (device.node.labels || []).join(', ') + ' · ' + device.state,
}));
```

逐步看：

1. snapshot 是 JSON.parse 得到的普通对象。
2. devices 是数组。
3. filter 保留具有 node 的 device。
4. map 把每个 device 转成下拉选项对象。
5. `device => ({ ... })` 返回对象，外层圆括号避免把它解释成函数体。
6. `labels || []` 给缺失 labels 一个空数组。
7. join 合并 label，不修改原数组。
8. 最终 nodes 仍是数组，供 showQuickPick 使用。

建议在 query.js 找到这段代码，先自己写出对应 Python，再继续读下一个 await。

## 19. new Promise、事件与属性访问器

quicklook.js 用 Promise 把“等待原生进程 ready”转换成可 await 的结果：

```js
function waitUntilReady(child) {
  return new Promise((resolve, reject) => {
    child.on('error', error => reject(error));
    // 收到有效 host-ready 消息后 resolve(panel)
  });
}
```

`new` 调用构造器，Promise 的 executor 函数会立即执行。resolve 表示操作成功，reject 表示失败。
它不是 Python 的生成器 yield，也不会自动创建线程。启动进程由 spawn 完成，Promise 只承载完成结果。
Node EventEmitter 的 `.on('event', listener)` 注册事件，`.emit(...)` 通知监听者；
浏览器 DOM 使用 addEventListener，VS Code 又有自己的事件注册接口，三者不要混用。

原生适配器把远端进程包装成普通 panel 对象：

```js
const panel = {
  get title() { return panelTitle; },
  set title(value) { panelTitle = value; },
  reveal() { send({ command: 'show' }); },
};
```

get/set 是属性访问器，使用 `panel.title` 和 `panel.title = value`，不是调用 title()。
近似 Python 的 @property / setter。对象中的 `reveal() { ... }` 是方法定义的简写。
它并不继承 VS Code 的某个 panel 类，而是提供调用方需要的少量同名操作。

## 20. 自测题

- `const records = new Map()` 为什么仍然可以 records.set？
- `fn` 与 `fn()` 在 registerCommand 参数里有什么差别？
- 为什么 value 为 0 时，`value || '?'` 与 `value ?? '?'` 不同？
- 为什么点击预览期间编辑源码，Python 查询结果返回后还要再次校验哈希？
- 为什么 panel.js 的 JSON replacer 不能随意改为箭头函数？
- 为什么普通 node 运行 extension.js 会找不到 vscode？

答案都能在上面的对应章节和项目注释中找到。下一步读 [实现原理](IMPLEMENTATION.zh-CN.md)。
