# 叠号邮箱（diehao-mail）

独立叠加层仓库，将 [Godwit](https://github.com/godwit-email/godwit) 邮箱引擎嵌入 [叠号（Multi-Agent Account Manager）](https://github.com/ldjx7/multi-agent-account-manager)，不拷贝、不分叉两个上游源码树，方便长期跟进双方版本更新。

## 设计原则

- **零改动 `godwit` 上游**：`sidecar/`（`godwit-maild`）以 Go 独立模块引入官方 `godwit` 的 `core`、`rpc` 与 `rpcbind`，对外提供仅监听 `127.0.0.1` 的本地接口。
- **最小化改动 `叠号` 上游**：所有 Rust 与前端代码注入到叠号 `.gitignore` 原生预留的扩展插槽（`src-tauri/src/extensions_local/`、`src/extensions/local/`、`src-tauri/capabilities/extensions-local.json`），仅对上游做 3 个文件的单行锚点补丁（屏蔽开源版未包含的 Pro 按钮、将应用内更新地址指向本仓库、独立 Windows 安装目录 `DiehaoMail`）。
- **一空间一进程隔离（邮箱叠号）**：`godwit` 的代理与钥匙串钩子在单进程内为全局单例。本仓库为每个邮箱空间启动独立 `godwit-maild` 进程，拥有独立数据目录、SQLite 数据库、缓存、系统钥匙串命名空间（`diehao-mail/<profileId>`）与出口代理。
- **直接复用叠号代理池**：每个邮箱空间支持 `跟随系统代理`、`直连`、`自定义代理` 或 `绑定叠号代理池`。绑定的代理池无可用节点时拒绝启动（不回退直连）；切换代理后自动重启对应引擎断开旧长连接；自定义代理模式下关闭本地 TXT DNS 探测，并通过代理远端解析远程图片与退订链接域名。
- **安全边界**：侧车鉴权令牌与代理密码通过 `stdin` 首行 JSON 传入，不进入命令行参数、环境变量或前端 WebView；前端全部通过 Tauri IPC 调用，不放宽叠号 CSP。
- **与官方叠号共存**：独立应用标识 `com.kkverse404.diehaomail` 与名称 `叠号邮箱`，不影响原版叠号数据与单实例锁。基于叠号开源社区版构建，不含官方发行版的闭源 Pro 模块。

## 目录结构

```text
upstream.json      锁定两个上游仓库的 tag 与 commit SHA
sidecar/           Go 侧车 godwit-maild（engine 封装 + HTTP/SSE/RPC 服务）
overlay/rust/      注入到叠号 src-tauri/src/extensions_local/ 的插件与进程托管
overlay/web/       注入到叠号 src/extensions/local/ 的纯 TS 三栏邮箱界面
overlay/config/    Tauri 权限配置、桌面构建覆盖配置与 NSIS 安装/卸载钩子
scripts/           上游同步、侧车构建、叠加层注入与契约守卫脚本
.github/workflows/ CI 检查、Windows/macOS 桌面发版与上游版本检查
```

## 本地构建（Windows / macOS）

环境要求：Go（与 `godwit/go.mod` 一致，当前 `1.27.5`）、Node.js 22+、Bun 1.4+、Rust 1.85+。

```bash
# 1. 拉取 upstream.json 锁定的两个上游版本
npm run sync

# 2. 校验命令清单、权限配置与上游补丁锚点
npm run verify

# 3. 编译 godwit-maild 并下载校验 Sqlitecore 原生库
npm run sidecar

# 4. 将叠加层注入 .upstream/diehao
npm run apply

# 5. 安装叠号依赖、拉取 sing-box 并构建/运行
cd .upstream/diehao
npm ci
node scripts/fetch-sing-box.mjs
npm run tauri -- build --config src-tauri/tauri.desktop.pro.conf.json
```

如需将 `.upstream/diehao` 恢复为纯净上游状态，运行 `npm run revert`。

## 升级上游版本

```bash
npm run check-upstream
```

更新 `upstream.json` 中的 `ref` 与 40 位 `commit` 后，运行 `npm run sync && npm run verify && npm run apply:check` 即可确认全部补丁锚点与扩展钩子是否兼容。推送 `v*` 标签将自动触发 GitHub Actions 构建 Windows NSIS 安装包与 macOS 通用 DMG 并发布 Release。

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
