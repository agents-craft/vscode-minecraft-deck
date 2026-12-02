# MineSect in VS Code

把 [Horizon](https://github.com/agents-craft/horizon)（MineSect）的游戏窗口放进 VS Code 的**编辑器区**——
不再是另开一个窗口独占屏幕，而是让游戏画面出现在你原本写代码的地方。

## 它解决什么问题

游戏窗口是原生 Win32 窗口，而 VS Code 的编辑器区是 Electron 的 DOM。DOM 里没法直接挂一个
HWND，所以这个扩展用两层配合：

| 层 | 做什么 |
| --- | --- |
| 扩展（TypeScript） | 在编辑器区开一个 Webview，让它上报自身位置；把游戏窗口摆到这块矩形上，并跟着面板一起动 |
| sidecar（Rust） | 用 Win32 找到 VS Code 与游戏的窗口，移动、裁剪、切换层级，并在结束时还原 |

两者通过标准输入输出的 JSON 行通信，sidecar 不依赖 Node 的原生模块，扩展也不含任何 C++ 编译步骤。

## 两种模式

| 模式 | 做法 | 画面 |
| --- | --- | --- |
| **follow**（默认） | 游戏保持独立窗口，贴在编辑器区上，用窗口区域裁掉多余部分，并保持在 VS Code 之上 | 正常渲染，推荐 |
| **embed**（实验） | `SetParent` 把游戏设为 VS Code 的子窗口，位置更精确、天然被裁剪 | ⚠️ **会空白** |

`embed` 为什么不能用作默认：Horizon 用 Vulkan 渲染，交换链属于创建它的顶层窗口。把窗口变成别的
进程的子窗口后，画面就不再出现（在 Windows + Intel Arc 上实测：位置、裁剪都正确，但窗口是空的），
要恢复必须解除父子关系。所以默认走 `follow`，`embed` 只留给愿意尝试的人。

## 快速开始

### 1. 构建 sidecar

```powershell
cargo build --release --manifest-path sidecar/Cargo.toml
```

### 2. 编译扩展

```powershell
npm install
npm run compile
```

### 3. 在 VS Code 里调试

按 <kbd>F5</kbd>（"Run Extension" 启动配置），在新窗口里打开本仓库，运行命令
**MineSect: 在编辑器区打开游戏窗口**。

## 命令

| 命令 | 作用 |
| --- | --- |
| `MineSect: 在编辑器区打开游戏窗口` | 打开游戏面板，并把已在运行的游戏窗口放上去 |
| `MineSect: 嵌入已在运行的游戏窗口` | 同上，但面板已开时只做接管 |
| `MineSect: 启动游戏并嵌入` | 调用 `horizon-launcher play`，窗口出现后自动接管 |
| `MineSect: 把游戏窗口放回原处` | 解除接管，还原样式与位置 |
| `MineSect: 把键盘焦点交给游戏` | 焦点从编辑器转到游戏窗口 |
| `MineSect: 诊断窗口` | 打印 sidecar 找到的两个窗口、矩形与模式 |
| `MineSect: 选择 horizon-client.exe 的位置` | 选好游戏可执行文件并写入 `minesect.clientPath` |

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `minesect.embedMode` | `auto` | `auto` / `follow` / `embed` |
| `minesect.sidecarPath` | 空 | sidecar 可执行文件路径；留空用 `sidecar/bin/win32-x64/` 或 `sidecar/target/release/` |
| `minesect.launcherPath` | 空 | `horizon-launcher.exe` 路径；留空从工作区的 `MineSect/launcher/target/` 里找 |
| `minesect.launcherArgs` | `["play"]` | 启动时传给启动器的参数 |
| `minesect.clientPath` | 空 | `horizon-client.exe` 路径（可写相对工作区的相对路径）；留空则按 `minesect.clientExe` 的进程名匹配 |
| `minesect.clientExe` | `horizon-client.exe` | 游戏进程名；`minesect.clientPath` 留空时使用 |
| `minesect.autoDetachOnPanelClose` | `true` | 关面板时自动还原 |

## 几何是怎么算准的

编辑器区的矩形不能靠 `window.screenX` 求出来：

```js
const rect = probe.getBoundingClientRect();
const scale = window.devicePixelRatio;
```

在 webview 的 iframe 里，`getBoundingClientRect()` 的 `left/top` 恒为 `0`（它相对 webview 视口，
而视口就是面板本身），`window.screenX/Y` 又是**整个 VS Code 窗口**的位置。两者相加永远等于
窗口客户区原点——活动栏、侧边栏、标签栏的偏移全部丢失，游戏会盖住整个工作台。

真正可靠的来源是**指针事件**：它同时带 `screenX`（屏幕绝对坐标）和 `clientX`（视口相对坐标），
两者之差就是 webview 视口在屏幕上的真实原点：

```js
origin = { x: event.screenX - event.clientX, y: event.screenY - event.clientY };
```

校准前 webview 不上报几何，扩展也就不会把游戏放到猜测的位置上。

指针事件需要有人把鼠标移进面板。`SetCursorPos` 只改位置、不产生输入，`SendInput` 又受输入队列
归属限制（测试进程、服务里拿不到），所以 sidecar 用 `PostMessageW` 把 `WM_MOUSEMOVE` 直接投给
Chromium 的渲染子窗口（`Chrome_RenderWidgetHostHWND`）。扩展按客户区内的几个分布点依次探测，
命中面板即完成校准，全程不需要用户移动鼠标。

集成测试守着这条链路（`src/test/geometry.test.ts`）：它会断言 `measured === true`，并断言算出的
矩形**不是**从客户区原点开始——一旦偏移再次丢失，测试立即失败。

## 已知限制

- **仅 Windows**：`SetParent`、窗口区域、DPI 这些调用只有 Win32 实现。
- 游戏必须**窗口化**运行，全屏（独占）窗口无法被移动或裁剪。
- `follow` 模式下游戏在 VS Code 之上：VS Code 最小化时它一起隐藏，把 VS Code 切到前台它就在。
- 跨屏 DPI 变化后需要重新运行一次接管命令。

## 目录结构

```text
.
├── package.json          # 扩展清单与设置
├── src/
│   ├── extension.ts      # 命令、控制器、几何换算入口
│   ├── panel.ts          # 编辑器区的 Webview 与尺寸上报
│   ├── sidecar.ts        # sidecar 进程与 JSON 行协议
│   └── protocol.ts       # 两端的消息类型
├── sidecar/              # Rust：所有 Win32 调用
│   └── src/{main,win,protocol}.rs
└── src/test/             # 集成测试（真实 VS Code 实例）
```

## 开发

```powershell
npm run compile      # tsc
cargo build --release --manifest-path sidecar/Cargo.toml
npx vscode-test      # 集成测试：测量编辑器区并核对 DPI 换算
```

集成测试会打开一个真实的 VS Code 窗口、测量编辑器区，断言换算出的物理矩形落在窗口客户区内。
`MINESECT_DUMP=<路径>` 可以把测量数据写成 JSON，方便人工核对。

## 贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)。禁止直接推 `main`，一律特性分支 + Pull Request。

## 许可证

本项目以 MIT 许可证发布。它**不包含** Horizon 的代码；Horizon 本体在
[agents-craft/horizon](https://github.com/agents-craft/horizon)，适用其自身的
LGPL-3.0-or-later。
