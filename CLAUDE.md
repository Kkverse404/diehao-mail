# CLAUDE.md (L1)

- `project`: `diehao-mail` — 独立叠加层仓库，将 Godwit 邮箱引擎注入叠号（Diehao）桌面端。
- `stack`: Go 1.27.5 (`sidecar/`) + Rust / Tauri 2 (`overlay/rust/`) + 纯 TypeScript / Vite 6 (`overlay/web/`) + Node.js ESM (`scripts/`)。
- `config`:
  - `upstream.json`: 锁定 `diehao` 与 `godwit` 的 `repo`、`ref` 与 40 位 `commit`。
  - `package.json`: 根目录无依赖便捷脚本入口（`sync` / `verify` / `apply` / `revert` / `sidecar` / `check-upstream`）。
  - `.github/workflows/ci.yml`: Windows/macOS 双端契约校验、Go 测试、TS 构建与 `cargo check`。
  - `.github/workflows/release.yml`: `v*` 标签与手动触发的桌面安装包构建与 Release 发布。
  - `.github/workflows/upstream-check.yml`: 每周一检查两个上游最新版本。
- `directory`:
  - `sidecar/`: 独立 Go 侧车 `godwit-maild`，复用 `godwit/core` 与 `rpcbind.ExposeUI`。
  - `overlay/rust/`: 注入 `src-tauri/src/extensions_local/` 的 Tauri 插件、空间存储与进程托管。
  - `overlay/web/`: 注入 `src/extensions/local/` 的 `DesktopExtension` 三栏邮箱界面。
  - `overlay/config/`: Tauri 权限声明、桌面构建覆盖配置与 NSIS 安装/卸载钩子。
  - `scripts/`: 上游同步、侧车编译、叠加层注入与契约守卫脚本。
