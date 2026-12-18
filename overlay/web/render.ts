// [INPUT]: Current MailState snapshot from state.ts and cached avatar data URLs from api.ts.
// [OUTPUT]: Pure HTML string for the 3-pane desktop mail stage (sidebar, thread list, reader pane).
// [POS]: View layer for #dm-stage; keeps DOM generation stateless and strictly HTML-escaped.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when data-dm-* action attributes or layout change.

import { getCachedMedia } from "./api";
import {
  avatarColorOf,
  buildReaderSrcDoc,
  escapeHtml,
  extractDisplayName,
  extractEmail,
  folderLabel,
  formatBytes,
  formatFullTime,
  formatRelativeTime,
  initialsOf,
  isMessageStarred,
  isMessageUnread,
} from "./format";
import type { MailState } from "./state";
import type { GodwitMessage, MessageSummary, ThreadSummary } from "./types";

function renderAvatar(
  profileId: string,
  kind: "avatar_msg" | "avatar_addr",
  key: string,
  label: string
): string {
  const cached = key ? getCachedMedia(profileId, kind, key) : undefined;
  if (cached) {
    return `<div class="dm-avatar"><img src="${escapeHtml(cached)}" alt="" /></div>`;
  }
  const color = avatarColorOf(key || label);
  const attr = key
    ? ` data-dm-avatar-kind="${kind}" data-dm-avatar-key="${escapeHtml(key)}"`
    : "";
  return `<div class="dm-avatar" style="background:${color}"${attr}>${escapeHtml(initialsOf(label))}</div>`;
}

function renderSidebar(state: MailState): string {
  const active = state.profiles.find((p) => p.id === state.activeProfileId);
  const dotClass = state.status?.lastError
    ? "is-err"
    : active?.running || state.status?.running
      ? "is-on"
      : "";
  const profileName = active?.name ?? "默认邮箱";
  const proxyLabel = state.status?.proxyLabel ?? active?.proxyLabel ?? "系统代理";

  const pillsHtml =
    state.profiles.length > 1
      ? `<div class="dm-profile-pills">
          ${state.profiles
            .map(
              (p) =>
                `<button class="dm-profile-pill ${p.id === state.activeProfileId ? "active" : ""}" data-dm-select-profile="${escapeHtml(p.id)}" type="button" title="${escapeHtml(`${p.name} · ${p.proxyLabel}`)}">${escapeHtml(p.name)}</button>`
            )
            .join("")}
        </div>`
      : "";

  const inboxUnread = Object.values(state.unreadByAccount).reduce((s, n) => s + (n || 0), 0);
  const isInbox = state.nav.kind === "unified" && state.nav.id === "inbox";
  const isStarred = state.nav.kind === "unified" && state.nav.id === "starred";

  const accountsHtml = state.accounts
    .map((acc) => {
      const collapsed = Boolean(state.collapsedAccounts[acc.ID]);
      const folders = state.foldersByAccount[acc.ID] ?? [];
      const foldersHtml = collapsed
        ? ""
        : folders
            .map((f) => {
              const isAct = state.nav.kind === "folder" && state.nav.folderId === f.ID;
              const label = folderLabel(f);
              return `
                <button class="dm-nav-item is-sub ${isAct ? "active" : ""}" data-dm-nav-folder="${f.ID}" data-dm-nav-account="${acc.ID}" data-dm-nav-label="${escapeHtml(label)}" type="button">
                  <span class="dm-nav-label">${escapeHtml(label)}</span>
                  ${f.Unread > 0 ? `<span class="dm-badge">${f.Unread}</span>` : ""}
                </button>`;
            })
            .join("");
      const statusMark = acc.Status && acc.Status !== "ok" ? " !" : "";
      return `
        <button class="dm-account-head" data-dm-toggle-account="${acc.ID}" type="button" title="${escapeHtml(acc.Email)}">
          <span class="dm-nav-label">${collapsed ? "▸" : "▾"} ${escapeHtml(acc.Name || acc.Email)}${statusMark}</span>
        </button>
        ${foldersHtml}`;
    })
    .join("");

  return `
    <aside class="dm-sidebar">
      <button class="dm-profile-btn" data-dm-action="open-profiles" type="button" title="管理独立邮箱空间与代理">
        <span class="dm-dot ${dotClass}"></span>
        <div class="dm-profile-meta">
          <div class="dm-profile-name">${escapeHtml(profileName)}</div>
          <div class="dm-profile-proxy">${escapeHtml(proxyLabel)}</div>
        </div>
        <span style="color:var(--text-muted);font-size:12px;">管理</span>
      </button>
      ${pillsHtml}
      <button class="dm-compose-btn" data-dm-action="compose-new" type="button" ${state.accounts.length === 0 ? "disabled" : ""}>写邮件</button>
      <div class="dm-nav-scroll">
        <button class="dm-nav-item ${isInbox ? "active" : ""}" data-dm-nav-unified="inbox" type="button">
          <span class="dm-nav-label">全部收件箱</span>
          ${inboxUnread > 0 ? `<span class="dm-badge">${inboxUnread}</span>` : ""}
        </button>
        <button class="dm-nav-item ${isStarred ? "active" : ""}" data-dm-nav-unified="starred" type="button">
          <span class="dm-nav-label">星标邮件</span>
          ${state.starredTotal > 0 ? `<span class="dm-badge">${state.starredTotal}</span>` : ""}
        </button>
        <div class="dm-section-head">
          <span>邮箱账号 (${state.accounts.length})</span>
          <button class="dm-link-btn" data-dm-action="add-account" type="button">+ 添加</button>
        </div>
        ${accountsHtml || `<div class="dm-hint" style="padding:4px 8px;">当前空间尚未绑定邮箱</div>`}
      </div>
      <div class="dm-sidebar-foot">
        <button class="dm-foot-btn" data-dm-action="sync-all" type="button" ${state.syncing ? "disabled" : ""}>${state.syncing ? "同步中..." : "同步"}</button>
        <button class="dm-foot-btn" data-dm-action="open-accounts" type="button">账号</button>
        <button class="dm-foot-btn" data-dm-action="open-profiles" type="button">空间</button>
      </div>
    </aside>`;
}

function renderThreadRow(profileId: string, thread: ThreadSummary, selected: boolean): string {
  const sender = extractDisplayName(thread.From);
  const email = extractEmail(thread.From);
  const unread = thread.Unread > 0;
  const countText = thread.Count > 1 ? ` (${thread.Count})` : "";
  return `
    <button class="dm-thread-row ${selected ? "active" : ""} ${unread ? "is-unread" : ""}" data-dm-open-thread="${thread.ID}" type="button">
      ${renderAvatar(profileId, "avatar_addr", email, sender)}
      <div class="dm-thread-body">
        <div class="dm-thread-top">
          <span class="dm-thread-from">${unread ? `<span class="dm-unread-dot"></span>` : ""}${escapeHtml(sender)}${escapeHtml(countText)}</span>
          <span class="dm-thread-time">${escapeHtml(formatRelativeTime(thread.LastDate))}</span>
        </div>
        <div class="dm-thread-subject">${escapeHtml(thread.Subject || "（无主题）")}</div>
        <div class="dm-thread-sub">
          <span class="dm-thread-snippet">${escapeHtml(thread.Snippet || "")}</span>
          <span class="dm-thread-marks">
            ${thread.HasAttachments ? `<span>📎</span>` : ""}
            ${thread.Flagged > 0 ? `<span class="dm-star-on">★</span>` : ""}
          </span>
        </div>
      </div>
    </button>`;
}

function renderSearchHitRow(profileId: string, msg: MessageSummary, selected: boolean): string {
  const sender = extractDisplayName(msg.From, msg.FromName);
  const unread = isMessageUnread(msg);
  return `
    <button class="dm-thread-row ${selected ? "active" : ""} ${unread ? "is-unread" : ""}" data-dm-open-thread="${msg.ThreadID}" data-dm-focus-msg="${msg.ID}" type="button">
      ${renderAvatar(profileId, "avatar_msg", String(msg.ID), sender)}
      <div class="dm-thread-body">
        <div class="dm-thread-top">
          <span class="dm-thread-from">${unread ? `<span class="dm-unread-dot"></span>` : ""}${escapeHtml(sender)}</span>
          <span class="dm-thread-time">${escapeHtml(formatRelativeTime(msg.Date))}</span>
        </div>
        <div class="dm-thread-subject">${escapeHtml(msg.Subject || "（无主题）")}</div>
        <div class="dm-thread-sub">
          <span class="dm-thread-snippet">${escapeHtml(msg.Snippet || "")}</span>
        </div>
      </div>
    </button>`;
}

function renderListPane(state: MailState): string {
  const title = state.searchActive
    ? `搜索结果 (${state.searchHits.length})`
    : state.nav.kind === "unified"
      ? state.nav.id === "inbox"
        ? "全部收件箱"
        : "星标邮件"
      : state.nav.label;

  const bannerHtml = state.errorBanner
    ? `<div class="dm-banner is-err">
        <span>${escapeHtml(state.errorBanner)}</span>
        <button class="dm-link-btn" data-dm-action="restart-engine" type="button" style="color:inherit;text-decoration:underline;">重试</button>
      </div>`
    : "";

  let rowsHtml = "";
  if (state.loadingList && state.threads.length === 0 && state.searchHits.length === 0) {
    rowsHtml = `<div class="dm-empty"><div class="dm-empty-desc">正在加载邮件...</div></div>`;
  } else if (state.accounts.length === 0 && !state.errorBanner) {
    rowsHtml = `
      <div class="dm-empty">
        <div class="dm-empty-title">还没有邮箱账号</div>
        <div class="dm-empty-desc">每个邮箱空间拥有独立数据库与出口代理，适合分号收信防串号。</div>
        <button class="dm-tool-btn is-primary" data-dm-action="add-account" type="button" style="margin-top:6px;">添加第一个邮箱</button>
      </div>`;
  } else if (state.searchActive) {
    rowsHtml =
      state.searchHits.length > 0
        ? state.searchHits
            .map((m) => renderSearchHitRow(state.activeProfileId, m, m.ThreadID === state.selectedThreadId))
            .join("")
        : `<div class="dm-empty"><div class="dm-empty-desc">没有找到匹配的邮件</div></div>`;
  } else {
    const visible = state.unreadOnly ? state.threads.filter((t) => t.Unread > 0) : state.threads;
    rowsHtml =
      visible.length > 0
        ? visible
            .map((t) => renderThreadRow(state.activeProfileId, t, t.ID === state.selectedThreadId))
            .join("") +
          (state.nextCursor
            ? `<button class="dm-load-more" data-dm-action="load-more" type="button">${state.loadingMore ? "加载中..." : "加载更多"}</button>`
            : "")
        : `<div class="dm-empty"><div class="dm-empty-desc">${state.unreadOnly ? "当前没有未读邮件" : "此文件夹暂无邮件"}</div></div>`;
  }

  return `
    <section class="dm-list-pane">
      <div class="dm-list-head">
        <div class="dm-list-title-row">
          <h2 class="dm-list-title">${escapeHtml(title)}</h2>
          <div class="dm-list-actions">
            <button class="dm-chip-btn ${state.unreadOnly ? "active" : ""}" data-dm-action="toggle-unread" type="button">未读</button>
            <button class="dm-chip-btn" data-dm-action="sync-all" type="button" title="刷新同步">↻</button>
          </div>
        </div>
        <div class="dm-search-wrap">
          <input id="dm-search-input" class="dm-search-input" type="text" placeholder="搜索邮件主题、发件人或正文..." value="${escapeHtml(state.searchQuery)}" />
          ${state.searchQuery ? `<button class="dm-search-clear" data-dm-action="clear-search" type="button" title="清空搜索">×</button>` : ""}
        </div>
      </div>
      ${bannerHtml}
      <div class="dm-thread-scroll" id="dm-thread-scroll">${rowsHtml}</div>
    </section>`;
}

function renderMessageCard(
  profileId: string,
  summary: MessageSummary,
  full: GodwitMessage | undefined,
  expanded: boolean,
  remoteLoaded: boolean
): string {
  const sender = extractDisplayName(summary.From, summary.FromName);
  const email = extractEmail(summary.From);
  const toList = (summary.To ?? []).join(", ");
  const ccList = (summary.Cc ?? []).join(", ");
  const attachments = (full?.Attachments ?? []).filter((a) => !a.Inline);

  let bodyHtml = "";
  if (expanded) {
    if (!full) {
      bodyHtml = `<div style="padding:16px;color:var(--text-sub);font-size:13px;">正在加载正文...</div>`;
    } else {
      const blocked = !remoteLoaded && full.RemoteImagesBlocked > 0;
      const remoteBar = blocked
        ? `<div class="dm-msg-remote-bar">
            <span>已拦截 ${full.RemoteImagesBlocked} 张远程图片（将通过当前空间代理加载，不暴露本机直连 IP）</span>
            <button class="dm-link-btn" data-dm-load-remote="${full.ID}" type="button" style="color:inherit;font-weight:600;">加载远程图片</button>
          </div>`
        : "";
      const srcDoc = buildReaderSrcDoc(full.HTML, full.Text, remoteLoaded);
      const attHtml =
        attachments.length > 0
          ? `<div class="dm-att-list">
              ${attachments
                .map(
                  (a) =>
                    `<button class="dm-att-chip" data-dm-save-att="${a.ID}" data-dm-att-name="${escapeHtml(a.Filename || "attachment")}" type="button">
                      <span>📎 ${escapeHtml(a.Filename || "attachment")}</span>
                      <span class="dm-att-size">${escapeHtml(formatBytes(a.Size))}</span>
                    </button>`
                )
                .join("")}
            </div>`
          : "";
      bodyHtml = `
        ${remoteBar}
        <div class="dm-msg-frame-wrap">
          <iframe class="dm-msg-frame" data-dm-msg-frame="${full.ID}" sandbox="allow-same-origin" srcdoc="${escapeHtml(srcDoc)}"></iframe>
        </div>
        ${attHtml}`;
    }
  }

  return `
    <article class="dm-msg-card">
      <div class="dm-msg-head" data-dm-toggle-msg="${summary.ID}">
        ${renderAvatar(profileId, "avatar_msg", String(summary.ID), sender)}
        <div class="dm-msg-head-main">
          <div class="dm-msg-sender-row">
            <div>
              <span class="dm-msg-sender">${escapeHtml(sender)}</span>
              ${email && email !== sender ? `<span class="dm-msg-addr">&lt;${escapeHtml(email)}&gt;</span>` : ""}
            </div>
            <span class="dm-msg-date">${escapeHtml(formatFullTime(summary.Date))}</span>
          </div>
          <div class="dm-msg-rcpt">
            ${
              expanded
                ? `收件人：${escapeHtml(toList || "—")}${ccList ? ` · 抄送：${escapeHtml(ccList)}` : ""}`
                : escapeHtml(summary.Snippet || "（点击展开）")
            }
          </div>
        </div>
      </div>
      ${bodyHtml}
    </article>`;
}

function renderReaderPane(state: MailState): string {
  if (state.selectedThreadId === null) {
    return `
      <section class="dm-reader-pane">
        <div class="dm-empty">
          <div class="dm-empty-title">选择一封邮件开始阅读</div>
          <div class="dm-empty-desc">可在左上角切换或新建独立邮箱空间，直接复用叠号代理池隔离收发。</div>
        </div>
      </section>`;
  }
  if (state.loadingThread && !state.openedThread) {
    return `
      <section class="dm-reader-pane">
        <div class="dm-empty"><div class="dm-empty-desc">正在读取会话...</div></div>
      </section>`;
  }
  const opened = state.openedThread;
  if (!opened) {
    return `
      <section class="dm-reader-pane">
        <div class="dm-empty"><div class="dm-empty-desc">无法加载该会话</div></div>
      </section>`;
  }
  const msgs = opened.Thread.Messages ?? [];
  const replyTarget = opened.Thread.ReplyTarget || msgs.at(-1)?.ID || 0;
  const anyUnread = msgs.some((m) => isMessageUnread(m));
  const anyStarred = msgs.some((m) => isMessageStarred(m));

  const cardsHtml = msgs
    .map((m) =>
      renderMessageCard(
        state.activeProfileId,
        m,
        state.loadedMessages[m.ID],
        Boolean(state.expandedMessages[m.ID]),
        Boolean(state.remoteImagesLoaded[m.ID])
      )
    )
    .join("");

  return `
    <section class="dm-reader-pane">
      <div class="dm-toolbar">
        <button class="dm-tool-btn is-primary" data-dm-compose-mode="reply" data-dm-source-msg="${replyTarget}" type="button">回复</button>
        <button class="dm-tool-btn" data-dm-compose-mode="reply_all" data-dm-source-msg="${replyTarget}" type="button">全部回复</button>
        <button class="dm-tool-btn" data-dm-compose-mode="forward" data-dm-source-msg="${replyTarget}" type="button">转发</button>
        <button class="dm-tool-btn" data-dm-action="archive-thread" type="button">归档</button>
        <button class="dm-tool-btn" data-dm-action="toggle-read" type="button">${anyUnread ? "标为已读" : "标为未读"}</button>
        <button class="dm-tool-btn" data-dm-action="toggle-star" type="button">${anyStarred ? "取消星标" : "星标"}</button>
        <div class="dm-tool-spacer"></div>
        <button class="dm-tool-btn is-danger" data-dm-action="delete-thread" type="button">删除</button>
      </div>
      <div class="dm-reader-scroll" id="dm-reader-scroll">
        <h1 class="dm-subject-head">${escapeHtml(opened.Thread.Subject || "（无主题）")}</h1>
        ${cardsHtml}
      </div>
    </section>`;
}

export function renderMailStageInner(state: MailState): string {
  return `${renderSidebar(state)}${renderListPane(state)}${renderReaderPane(state)}`;
}
