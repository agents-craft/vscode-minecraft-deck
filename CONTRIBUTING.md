# 贡献

感谢你对本项目的兴趣。这里只写**换个人 clone 之后仍然成立**的约定。

## 分支与合并（GitHub Flow）

- `main` 随时可发布，**禁止直接推送**。
- 每次改动都从 `main` 切出特性分支：`feat/<描述>`、`fix/<描述>`、`docs/<描述>`。
- 通过 Pull Request 合入，合并方式用 Squash。

## 提交信息

采用 gitmoji + 约定式提交，例如：

```text
✨ feat(面板): 编辑器区尺寸变化时平滑跟随
```

## 提交前自检

```powershell
npm run compile
cargo build --release --manifest-path sidecar/Cargo.toml
npx vscode-test
```

## 代码约定

- **Win32 调用只放在 `sidecar/src/win.rs`**。扩展侧不碰原生 API，这样扩展保持可跨平台编译，
  平台差异集中在一个文件里。
- **几何换算只放在 `src/panel.ts`**（`toPhysical` / `frameInset`）。这块最容易算错，改动请补测试。
- sidecar 的状态由一把锁保护：**任何 `state()` 的锁都不能跨过会再次加锁的调用**。实测踩过：
  `attach` 持锁后调 `embed`，`embed` 再取锁就会永久阻塞。
- 协议改动要同时更新 `src/protocol.ts` 与 `sidecar/src/protocol.rs`，两边字段名保持一致。

## 关于 `embed` 模式

`embed`（`SetParent` 子窗口）在 Horizon 的 Vulkan 渲染下**没有画面**，这是交换链归属造成的，
不是这里能修的 bug。改动涉及它时请保持 `follow` 为默认，并在 README 里同步说明。

## 不要做的事

- 不要提交 `sidecar/target/`、`out/`、`node_modules/` 或测试产物。
- 不要把玩具体世界的经验（坐标、存档状态）写进仓库。
