# overlay/web/CLAUDE.md

- `module`: `overlay/web`
- `level`: L2
- `parent`: `../../CLAUDE.md`
- `members`:
  - `index.ts`: `DesktopExtension` 入口（`id: "diehao-mail"`），维护持久 DOM 挂载节点并在 `patchOnSnapshot` 中拦截无关整树重绘。
  - `api.ts`: `plugin:pro|mail_*` 类型化 IPC 封装、事件订阅与上限 240 条的媒体 data URL 缓存。
  - `types.ts`: 空间、代理池、状态与 `godwit` `core.Service` JSON 接口定义。
  - `format.ts`: HTML 转义、时间/字节格式化、文件夹排序与远端图片延迟改写的沙箱 `srcdoc` 生成器。
  - `state.ts`: `MailController` 状态机与异步业务动作（空间切换、同步、搜索、阅读、撰写、OAuth 与账号管理）。
  - `render.ts`: 三栏邮箱主舞台（侧栏空间/文件夹、会话列表、阅读区与沙箱正文）HTML 渲染器。
  - `modals.ts`: 写邮件、添加邮箱（含 OAuth 复制链接）、邮箱空间管理与账号管理弹窗渲染器。
  - `events.ts`: 委托事件绑定、搜索防抖、iframe 高度自适应、外链拦截与头像/远程图片懒加载。
  - `styles.css`: `.dm-*` 作用域样式，直接复用叠号浅/深色主题 CSS 变量。
- `protocol`: 增删 `data-dm-*` 属性或 IPC 命令时同步更新 `events.ts`、`render.ts`/`modals.ts`、`api.ts` 与本文件。
