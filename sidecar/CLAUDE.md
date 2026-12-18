# sidecar/CLAUDE.md

- `module`: `sidecar` (`godwit-maild`)
- `level`: L2
- `parent`: `../CLAUDE.md`
- `members`:
  - `go.mod`: 声明 `godwit-maild` 模块及 `godwit` / `go-keyring` 依赖，由 `build-sidecar.mjs` 动态生成 `go.work` 联编。
  - `engine.go`: 无进程退出逻辑的 `mailEngine` 封装、`core.Service` 编译期接口断言与防本地 DNS 泄露的代理 HTTP 客户端。
  - `keyring.go`: `namespacedKeyring`，将 `core.Keyring` 隔离到系统钥匙串服务 `diehao-mail/<profileId>/<service>`。
  - `server.go`: 仅监听 `127.0.0.1` 的 HTTP/SSE/RPC/媒体接口，鉴权采用常量时间 Bearer 令牌比对。
  - `main.go`: CLI 入口，从 `stdin` 首行读取 `{token, proxyMode, proxyUrl}`，向 `stdout` 输出单行就绪 JSON，监听 `stdin` EOF 退出。
  - `main_test.go`: 代理参数解析、文件名清洗、`stdin` 握手及真实 `core.Service` 鉴权/RPC/上传测试。
- `protocol`: 变更路由、CLI 参数或 `stdin` 握手结构时，同步更新 `overlay/rust/sidecar.rs` 与本文件。
