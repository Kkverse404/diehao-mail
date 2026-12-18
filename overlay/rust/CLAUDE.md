# overlay/rust/CLAUDE.md

- `module`: `overlay/rust`
- `level`: L2
- `parent`: `../../CLAUDE.md`
- `members`:
  - `mod.rs`: 注入为 `extensions_local/mod.rs`，实现上游 Pro 钩子安全空桩并注册桌面端 `pro` 内联插件。
  - `commands.txt`: 供上游 `build.rs` 注册内联插件权限的 11 个 `mail_*` 命令清单。
  - `commands.rs`: `#[tauri::command]` 入口层，串联空间 CRUD、状态、RPC、媒体、附件对话框与代理池列表。
  - `profiles.rs`: `MailProfile` 原子落盘存储（`<app_data_dir>/diehao-mail/profiles.json`），保障 `default` 空间常驻。
  - `proxy.rs`: 复用 `SessionManager::resolve_external_proxy_url` 解析自定义代理与叠号代理池，脱敏展示标签。
  - `sidecar.rs`: 按空间懒启动与托管 `godwit-maild`，注入 `stdin` 初始化行与 `MYGO_NATIVE_SQLITECORE`，转发 SSE 事件。
- `protocol`: 增删命令时同步更新 `commands.txt`、`mod.rs`、`overlay/config/capabilities-patch.json`、`overlay/web/api.ts` 并运行 `npm run verify`。
