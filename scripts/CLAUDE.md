# scripts/CLAUDE.md

- `module`: `scripts`
- `level`: L2
- `parent`: `../CLAUDE.md`
- `members`:
  - `sync-upstreams.mjs`: 按 `upstream.json` 浅克隆并校验两个上游 `commit`，支持 `--check-latest` 查询最新 Release。
  - `build-sidecar.mjs`: 自动补齐 `godwit` 缺失的 `catalog_gen.go`，合成临时 `go.work` 编译多目标 `godwit-maild` 并按 SHA-256 拉取 `Sqlitecore`。
  - `apply-pro.mjs`: 将 `overlay/` 注入叠号目录并执行 5 处精确单命中锚点补丁，支持 `--check` 与 `--revert`。
  - `verify-overlay.mjs`: 校验 `upstream.json`、命令清单、权限隔离、`tauri.desktop.pro.conf.json` 与上游钩子/锚点一致性。
  - `smoke-sidecar.mjs`: 黑盒冒烟脚本，带 `MYGO_NATIVE_SQLITECORE` 启动真实侧车并校验鉴权、RPC 与 `stdin` EOF 优雅退出。
- `protocol`: 修改注入映射或补丁锚点后运行 `npm run verify` 并更新本文件。
