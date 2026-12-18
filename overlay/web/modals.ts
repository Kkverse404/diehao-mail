// [INPUT]: Current MailState modal variant, profiles, proxyPools, accounts, and optional OAuth auth URL.
// [OUTPUT]: HTML string rendered inside Diehao's host modal overlay slot for compose/account/profile dialogs.
// [POS]: Modal view layer paired with render.ts and events.ts; strictly HTML-escaped and keyboard-closable.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when modal inputs or data-dm-* actions change.

import { escapeHtml, formatBytes } from "./format";
import type { MailState } from "./state";

function wrapModal(overlayClass: string, title: string, body: string, foot: string, wide = false): string {
  return `
    <div id="dm-modal-overlay" class="${escapeHtml(overlayClass)}" data-dm-modal-backdrop="1">
      <div class="dm-modal-box ${wide ? "is-wide" : ""}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
        <div class="dm-modal-head">
          <div class="dm-modal-title">${escapeHtml(title)}</div>
          <button class="dm-modal-close" data-dm-action="close-modal" type="button" aria-label="关闭">×</button>
        </div>
        <div class="dm-modal-body">${body}</div>
        <div class="dm-modal-foot">${foot}</div>
      </div>
    </div>`;
}

function renderComposeModal(state: MailState, overlayClass: string): string {
  if (state.modal.kind !== "compose") return "";
  const d = state.modal.data;
  const titleMap = { new: "写邮件", reply: "回复", reply_all: "全部回复", forward: "转发" };
  const sendable = state.accounts.filter((a) => a.Kind !== "local_archive" && !a.ReceiveOnly);
  const accOptions = sendable
    .map(
      (a) =>
        `<option value="${a.ID}" ${a.ID === d.accountId ? "selected" : ""}>${escapeHtml(a.Name ? `${a.Name} <${a.Email}>` : a.Email)}</option>`
    )
    .join("");
  const attHtml =
    d.attachments.length > 0
      ? `<div class="dm-att-list" style="padding:8px 0;border:none;background:transparent;">
          ${d.attachments
            .map(
              (a) =>
                `<span class="dm-att-chip" style="cursor:default;">
                  <span>📎 ${escapeHtml(a.Filename)} (${escapeHtml(formatBytes(a.Size))})</span>
                  <button class="dm-link-btn" data-dm-remove-att="${a.ID}" type="button">×</button>
                </span>`
            )
            .join("")}
        </div>`
      : "";

  const body = `
    <div class="dm-field">
      <label class="dm-label" for="dm-c-from">发件账号</label>
      <select id="dm-c-from" class="dm-select" data-dm-compose-field="accountId">${accOptions}</select>
    </div>
    <div class="dm-field">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <label class="dm-label" for="dm-c-to">收件人（多个用逗号分隔）</label>
        <button class="dm-link-btn" data-dm-action="compose-toggle-cc" type="button">${d.showCcBcc ? "隐藏抄送/密送" : "抄送 / 密送"}</button>
      </div>
      <input id="dm-c-to" class="dm-input" type="text" data-dm-compose-field="to" value="${escapeHtml(d.to)}" placeholder="alice@example.com" />
    </div>
    ${
      d.showCcBcc
        ? `<div class="dm-field-row">
            <div class="dm-field">
              <label class="dm-label" for="dm-c-cc">抄送 (CC)</label>
              <input id="dm-c-cc" class="dm-input" type="text" data-dm-compose-field="cc" value="${escapeHtml(d.cc)}" />
            </div>
            <div class="dm-field">
              <label class="dm-label" for="dm-c-bcc">密送 (BCC)</label>
              <input id="dm-c-bcc" class="dm-input" type="text" data-dm-compose-field="bcc" value="${escapeHtml(d.bcc)}" />
            </div>
          </div>`
        : ""
    }
    <div class="dm-field">
      <label class="dm-label" for="dm-c-subject">主题</label>
      <input id="dm-c-subject" class="dm-input" type="text" data-dm-compose-field="subject" value="${escapeHtml(d.subject)}" placeholder="请输入邮件主题" />
    </div>
    <div class="dm-field">
      <label class="dm-label" for="dm-c-body">正文</label>
      <textarea id="dm-c-body" class="dm-textarea" data-dm-compose-field="bodyText" placeholder="写点什么...">${escapeHtml(d.bodyText)}</textarea>
      ${d.quotedHtml.trim() ? `<div class="dm-hint">发送时将自动保留下方原邮件引用内容与签名。</div>` : ""}
    </div>
    ${attHtml}
    ${d.error ? `<div class="dm-hint is-err">${escapeHtml(d.error)}</div>` : ""}`;

  const foot = `
    <button class="dm-tool-btn" data-dm-action="compose-add-att" type="button" ${d.busy ? "disabled" : ""}>+ 附件</button>
    <div class="dm-tool-spacer"></div>
    <button class="dm-tool-btn is-danger" data-dm-action="compose-discard" type="button" ${d.busy ? "disabled" : ""}>丢弃</button>
    <button class="dm-tool-btn" data-dm-action="compose-save" type="button" ${d.busy ? "disabled" : ""}>存草稿</button>
    <button class="dm-tool-btn is-primary" data-dm-action="compose-send" type="button" ${d.busy ? "disabled" : ""}>${d.busy ? "处理中..." : "发送"}</button>`;

  return wrapModal(overlayClass, titleMap[d.mode], body, foot, true);
}

function renderAddAccountModal(state: MailState, overlayClass: string, oauthAuthUrl: string): string {
  if (state.modal.kind !== "add-account") return "";
  const d = state.modal.data;
  const activeProfile = state.profiles.find((p) => p.id === state.activeProfileId);
  const prov = state.providers.find((p) => p.ID === d.providerId);
  const provOptions = [
    `<option value="">手动配置 / 自动识别</option>`,
    ...state.providers.map(
      (p) => `<option value="${escapeHtml(p.ID)}" ${p.ID === d.providerId ? "selected" : ""}>${escapeHtml(p.Name || p.ID)}</option>`
    ),
  ].join("");

  const oauthHtml = prov?.OAuth
    ? `<div class="dm-oauth-box">
        <div style="font-size:12.5px;font-weight:600;">OAuth 2.0 授权登录（${escapeHtml(prov.Name)}）</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="dm-tool-btn is-primary" data-dm-action="start-oauth" type="button" ${d.oauthBusy || d.busy ? "disabled" : ""}>${d.oauthBusy ? "等待浏览器回调..." : d.oauthFlowId ? "重新授权" : "生成授权链接"}</button>
          ${oauthAuthUrl ? `<button class="dm-tool-btn" data-dm-action="open-oauth-url" type="button">用默认浏览器打开</button><button class="dm-tool-btn" data-dm-action="copy-oauth-url" type="button">复制链接（防串号）</button>` : ""}
        </div>
        ${d.oauthFlowId ? `<div class="dm-hint" style="color:var(--online);">已完成授权：${escapeHtml(d.oauthEmail || d.email)}</div>` : `<div class="dm-hint">令牌交换会走当前空间代理（${escapeHtml(activeProfile?.proxyLabel ?? "系统代理")}）。如需隔离浏览器 Cookie，建议复制链接粘贴到独立代理浏览器。</div>`}
      </div>`
    : "";

  const body = `
    <div class="dm-hint">将添加到空间：<strong>${escapeHtml(activeProfile?.name ?? "默认邮箱")}</strong>（${escapeHtml(activeProfile?.proxyLabel ?? "系统代理")}）</div>
    <div class="dm-field">
      <label class="dm-label" for="dm-a-email">邮箱地址</label>
      <div style="display:flex;gap:8px;">
        <input id="dm-a-email" class="dm-input" type="email" data-dm-acc-field="email" value="${escapeHtml(d.email)}" placeholder="name@example.com" />
        <button class="dm-tool-btn" data-dm-action="detect-provider" type="button" ${d.busy ? "disabled" : ""}>自动识别</button>
      </div>
    </div>
    <div class="dm-field-row">
      <div class="dm-field">
        <label class="dm-label" for="dm-a-provider">服务商</label>
        <select id="dm-a-provider" class="dm-select" data-dm-acc-field="providerId">${provOptions}</select>
      </div>
      <div class="dm-field">
        <label class="dm-label" for="dm-a-name">发件人显示名（可选）</label>
        <input id="dm-a-name" class="dm-input" type="text" data-dm-acc-field="name" value="${escapeHtml(d.name)}" />
      </div>
    </div>
    ${oauthHtml}
    ${
      !d.oauthFlowId
        ? `<div class="dm-field">
            <label class="dm-label" for="dm-a-pass">密码 / 应用专用密码 / 授权码</label>
            <input id="dm-a-pass" class="dm-input" type="password" data-dm-acc-field="password" value="${escapeHtml(d.password)}" placeholder="凭据仅存入当前空间隔离钥匙串" />
          </div>`
        : ""
    }
    <div>
      <button class="dm-link-btn" data-dm-action="acc-toggle-advanced" type="button">${d.showAdvanced ? "▾ 收起服务器高级设置" : "▸ 展开 IMAP / SMTP 高级设置"}</button>
    </div>
    ${
      d.showAdvanced
        ? `<div class="dm-field">
            <label class="dm-label">收件服务器 (${escapeHtml(d.recvProtocol.toUpperCase())})</label>
            <div class="dm-field-row-3">
              <input class="dm-input" type="text" data-dm-acc-field="imapHost" value="${escapeHtml(d.imapHost)}" placeholder="imap.example.com" />
              <input class="dm-input" type="number" data-dm-acc-field="imapPort" value="${escapeHtml(d.imapPort)}" placeholder="993" />
              <select class="dm-select" data-dm-acc-field="imapSecurity">
                <option value="tls" ${d.imapSecurity === "tls" ? "selected" : ""}>SSL/TLS</option>
                <option value="starttls" ${d.imapSecurity === "starttls" ? "selected" : ""}>STARTTLS</option>
                <option value="none" ${d.imapSecurity === "none" ? "selected" : ""}>无加密</option>
              </select>
            </div>
          </div>
          <div class="dm-field">
            <label class="dm-label">发件服务器 (${escapeHtml(d.sendProtocol.toUpperCase())})</label>
            <div class="dm-field-row-3">
              <input class="dm-input" type="text" data-dm-acc-field="smtpHost" value="${escapeHtml(d.smtpHost)}" placeholder="smtp.example.com" />
              <input class="dm-input" type="number" data-dm-acc-field="smtpPort" value="${escapeHtml(d.smtpPort)}" placeholder="465" />
              <select class="dm-select" data-dm-acc-field="smtpSecurity">
                <option value="tls" ${d.smtpSecurity === "tls" ? "selected" : ""}>SSL/TLS</option>
                <option value="starttls" ${d.smtpSecurity === "starttls" ? "selected" : ""}>STARTTLS</option>
                <option value="none" ${d.smtpSecurity === "none" ? "selected" : ""}>无加密</option>
              </select>
            </div>
          </div>
          <div class="dm-field">
            <label class="dm-label" for="dm-a-user">自定义登录用户名（留空默认同邮箱）</label>
            <input id="dm-a-user" class="dm-input" type="text" data-dm-acc-field="username" value="${escapeHtml(d.username)}" />
          </div>`
        : ""
    }
    ${d.notice ? `<div class="dm-hint">${escapeHtml(d.notice)}</div>` : ""}
    ${d.error ? `<div class="dm-hint is-err">${escapeHtml(d.error)}</div>` : ""}`;

  const foot = `
    <button class="dm-tool-btn" data-dm-action="close-modal" type="button">取消</button>
    <button class="dm-tool-btn" data-dm-action="test-account" type="button" ${d.busy ? "disabled" : ""}>测试连接</button>
    <button class="dm-tool-btn is-primary" data-dm-action="save-account" type="button" ${d.busy ? "disabled" : ""}>${d.busy ? "验证中..." : "添加邮箱"}</button>`;

  return wrapModal(overlayClass, "添加邮箱账号", body, foot);
}

function renderProfilesModal(state: MailState, overlayClass: string): string {
  if (state.modal.kind !== "profiles") return "";
  const d = state.modal.data;
  const showForm = d.creating || d.editingId !== null;

  const listHtml = state.profiles
    .map((p) => {
      const isActive = p.id === state.activeProfileId;
      const confirm = d.confirmDeleteId === p.id;
      return `
        <div class="dm-card-item ${isActive ? "active" : ""}">
          <div class="dm-card-info">
            <div class="dm-card-title">
              <span class="dm-dot ${p.running ? "is-on" : ""}"></span>
              <span>${escapeHtml(p.name)}</span>
              ${isActive ? `<span class="dm-badge">当前</span>` : ""}
            </div>
            <div class="dm-card-sub">代理：${escapeHtml(p.proxyLabel)} · 状态：${p.running ? "运行中" : "未启动"}</div>
            <div class="dm-card-sub">${escapeHtml(p.dataDir)}</div>
          </div>
          <div class="dm-card-btns">
            ${!isActive ? `<button class="dm-tool-btn" data-dm-profile-switch="${escapeHtml(p.id)}" type="button">切换</button>` : ""}
            <button class="dm-tool-btn" data-dm-profile-edit="${escapeHtml(p.id)}" type="button">编辑</button>
            ${p.running ? `<button class="dm-tool-btn" data-dm-profile-restart="${escapeHtml(p.id)}" type="button">重启</button>` : ""}
            ${
              p.id !== "default"
                ? confirm
                  ? `<button class="dm-tool-btn is-danger" data-dm-profile-delete-confirm="${escapeHtml(p.id)}" type="button">确认删除</button>`
                  : `<button class="dm-tool-btn is-danger" data-dm-profile-delete-ask="${escapeHtml(p.id)}" type="button">删除</button>`
                : ""
            }
          </div>
        </div>`;
    })
    .join("");

  const poolOptions =
    state.proxyPools.length > 0
      ? state.proxyPools
          .map(
            (pool) =>
              `<option value="${escapeHtml(pool.id)}" ${pool.id === d.proxyPoolId ? "selected" : ""}>${escapeHtml(pool.name)}（手动 ${pool.manualCount} / 订阅 ${pool.subscriptionCount}${pool.dynamicRotating ? " · 轮换" : ""}）</option>`
          )
          .join("")
      : `<option value="">暂无可用代理池（请先在顶部「代理池」创建）</option>`;

  const formHtml = showForm
    ? `<div class="dm-oauth-box">
        <div style="font-size:13px;font-weight:700;">${d.editingId ? "编辑邮箱空间" : "新建独立邮箱空间"}</div>
        <div class="dm-field-row">
          <div class="dm-field">
            <label class="dm-label" for="dm-p-name">空间名称</label>
            <input id="dm-p-name" class="dm-input" type="text" data-dm-prof-field="name" value="${escapeHtml(d.name)}" placeholder="例如：美区 Gmail 1" />
          </div>
          <div class="dm-field">
            <label class="dm-label" for="dm-p-mode">出口代理模式</label>
            <select id="dm-p-mode" class="dm-select" data-dm-prof-field="proxyMode">
              <option value="system" ${d.proxyMode === "system" ? "selected" : ""}>跟随系统代理</option>
              <option value="direct" ${d.proxyMode === "direct" ? "selected" : ""}>直连（不走代理）</option>
              <option value="custom" ${d.proxyMode === "custom" ? "selected" : ""}>自定义代理地址</option>
              <option value="pool" ${d.proxyMode === "pool" ? "selected" : ""}>绑定叠号代理池</option>
            </select>
          </div>
        </div>
        ${
          d.proxyMode === "custom"
            ? `<div class="dm-field">
                <label class="dm-label" for="dm-p-url">代理地址（支持 http / https / socks5 与 {account} 模板）</label>
                <input id="dm-p-url" class="dm-input" type="text" data-dm-prof-field="proxyUrl" value="${escapeHtml(d.proxyUrl)}" placeholder="socks5://127.0.0.1:7890" />
              </div>`
            : ""
        }
        ${
          d.proxyMode === "pool"
            ? `<div class="dm-field">
                <label class="dm-label" for="dm-p-pool">选择代理池</label>
                <select id="dm-p-pool" class="dm-select" data-dm-prof-field="proxyPoolId">${poolOptions}</select>
                <div class="dm-hint">若绑定的代理池无可用节点，该空间会拒绝启动，绝不回退直连。</div>
              </div>`
            : ""
        }
        <div class="dm-hint">修改代理会自动重启该空间的独立引擎，立即断开旧 IP 上的长连接；自定义代理模式下会关闭本地 TXT DNS 探测并通过代理远端解析图片域名。</div>
        ${d.error ? `<div class="dm-hint is-err">${escapeHtml(d.error)}</div>` : ""}
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button class="dm-tool-btn" data-dm-action="profile-cancel" type="button">取消</button>
          <button class="dm-tool-btn is-primary" data-dm-action="profile-save" type="button" ${d.busy ? "disabled" : ""}>${d.busy ? "保存中..." : "保存"}</button>
        </div>
      </div>`
    : "";

  const body = `
    <div class="dm-hint">每个空间独立运行一个邮箱引擎进程，拥有隔离的数据库、缓存、钥匙串命名空间与代理出口，适合邮箱叠号隔离。</div>
    <div class="dm-card-list">${listHtml}</div>
    ${formHtml}
    ${!showForm && d.error ? `<div class="dm-hint is-err">${escapeHtml(d.error)}</div>` : ""}`;

  const foot = `
    ${!showForm ? `<button class="dm-tool-btn is-primary" data-dm-action="profile-new" type="button">+ 新建空间</button>` : ""}
    <div class="dm-tool-spacer"></div>
    <button class="dm-tool-btn" data-dm-action="close-modal" type="button">完成</button>`;

  return wrapModal(overlayClass, "邮箱空间（叠号隔离与代理）", body, foot, true);
}

function renderAccountsModal(state: MailState, overlayClass: string): string {
  if (state.modal.kind !== "accounts") return "";
  const m = state.modal;
  const listHtml =
    state.accounts.length > 0
      ? state.accounts
          .map((acc) => {
            const confirm = m.confirmRemoveId === acc.ID;
            return `
              <div class="dm-card-item">
                <div class="dm-card-info">
                  <div class="dm-card-title">${escapeHtml(acc.Email)}</div>
                  <div class="dm-card-sub">服务商：${escapeHtml(acc.Provider || "自定义")} · 状态：${escapeHtml(acc.Status || "ok")}${acc.StatusDetail ? ` (${escapeHtml(acc.StatusDetail)})` : ""}</div>
                </div>
                <div class="dm-card-btns">
                  ${
                    confirm
                      ? `<button class="dm-tool-btn is-danger" data-dm-acc-remove-confirm="${acc.ID}" type="button" ${m.busy ? "disabled" : ""}>确认移除</button>`
                      : `<button class="dm-tool-btn is-danger" data-dm-acc-remove-ask="${acc.ID}" type="button" ${m.busy ? "disabled" : ""}>移除</button>`
                  }
                </div>
              </div>`;
          })
          .join("")
      : `<div class="dm-hint">当前空间暂无邮箱账号。</div>`;

  const body = `
    <div class="dm-card-list">${listHtml}</div>
    ${m.error ? `<div class="dm-hint is-err">${escapeHtml(m.error)}</div>` : ""}`;
  const foot = `
    <button class="dm-tool-btn is-primary" data-dm-action="add-account" type="button">+ 添加邮箱</button>
    <div class="dm-tool-spacer"></div>
    <button class="dm-tool-btn" data-dm-action="close-modal" type="button">关闭</button>`;
  return wrapModal(overlayClass, "当前空间邮箱账号", body, foot);
}

export function renderMailModal(state: MailState, overlayClass: string, oauthAuthUrl: string): string {
  switch (state.modal.kind) {
    case "compose":
      return renderComposeModal(state, overlayClass);
    case "add-account":
      return renderAddAccountModal(state, overlayClass, oauthAuthUrl);
    case "profiles":
      return renderProfilesModal(state, overlayClass);
    case "accounts":
      return renderAccountsModal(state, overlayClass);
    default:
      return "";
  }
}
