// [INPUT]: Raw mail addresses, timestamps, byte sizes, folder roles, flags, and sanitized Godwit HTML.
// [OUTPUT]: Pure formatted strings, avatar metadata, and sandboxed iframe srcdoc with proxy-staged remote images.
// [POS]: Stateless formatting and HTML sanitization helper shared by render.ts, modals.ts, and state.ts.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when reader HTML rules or folder labels change.

import type { GodwitFolder, MessageSummary } from "./types";

const AVATAR_PALETTE = [
  "#2563eb",
  "#0891b2",
  "#059669",
  "#d97706",
  "#dc2626",
  "#7c3aed",
  "#db2777",
  "#4f46e5",
];

const FOLDER_ROLE_LABELS: Record<string, string> = {
  inbox: "收件箱",
  sent: "已发送",
  drafts: "草稿箱",
  archive: "归档",
  junk: "垃圾邮件",
  trash: "回收站",
  starred: "星标邮件",
  all: "全部邮件",
};

const FOLDER_ROLE_ORDER: Record<string, number> = {
  inbox: 1,
  starred: 2,
  drafts: 3,
  sent: 4,
  archive: 5,
  junk: 6,
  trash: 7,
  all: 8,
};

export function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function extractDisplayName(raw: string, fallbackName?: string): string {
  const explicit = (fallbackName ?? "").trim();
  if (explicit) return explicit;
  const s = (raw ?? "").trim();
  const lt = s.indexOf("<");
  if (lt > 0) {
    const name = s.slice(0, lt).trim().replace(/^["']|["']$/g, "");
    if (name) return name;
  }
  const email = extractEmail(s);
  return email || s || "未知发件人";
}

export function extractEmail(raw: string): string {
  const s = (raw ?? "").trim();
  const match = s.match(/<([^>]+)>/);
  if (match && match[1]) {
    return match[1].trim();
  }
  return s;
}

export function initialsOf(label: string): string {
  const clean = label.trim().replace(/^["'<]+/, "");
  if (!clean) return "?";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && /^[A-Za-z0-9]/.test(parts[0]) && /^[A-Za-z0-9]/.test(parts[1])) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return Array.from(clean)[0].toUpperCase();
}

export function avatarColorOf(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

export function formatRelativeTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "昨天";
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatFullTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(1)} ${units[idx]}`;
}

export function folderLabel(folder: GodwitFolder): string {
  const role = (folder.Role ?? "").toLowerCase();
  if (role && FOLDER_ROLE_LABELS[role]) {
    return FOLDER_ROLE_LABELS[role];
  }
  if (folder.Delim && folder.Name.includes(folder.Delim)) {
    const parts = folder.Name.split(folder.Delim);
    return parts[parts.length - 1] || folder.Name;
  }
  return folder.Name;
}

export function sortFolders(folders: GodwitFolder[]): GodwitFolder[] {
  return [...folders].sort((a, b) => {
    const oa = FOLDER_ROLE_ORDER[(a.Role ?? "").toLowerCase()] ?? 50;
    const ob = FOLDER_ROLE_ORDER[(b.Role ?? "").toLowerCase()] ?? 50;
    if (oa !== ob) return oa - ob;
    return folderLabel(a).localeCompare(folderLabel(b), "zh-CN");
  });
}

export function isMessageUnread(msg: MessageSummary): boolean {
  const flags = msg.Flags ?? [];
  return !flags.includes("\\Seen");
}

export function isMessageStarred(msg: MessageSummary): boolean {
  const flags = msg.Flags ?? [];
  return flags.includes("\\Flagged");
}

export function parseAddressList(raw: string): string[] {
  return raw
    .split(/[,;，；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function plainTextToHtml(text: string): string {
  const normalized = text.replaceAll("\r\n", "\n").trimEnd();
  if (!normalized) return "";
  return normalized
    .split("\n")
    .map((line) => (line ? `<p>${escapeHtml(line)}</p>` : "<p><br></p>"))
    .join("");
}

/**
 * Rewrites absolute http(s) image references so the WebView never bypasses
 * the profile's isolated proxy or CSP. Parent hydration loads them via IPC.
 */
export function deferRemoteImages(sanitizedHtml: string, allowRemote = false): string {
  if (!sanitizedHtml) return "";
  const doc = new DOMParser().parseFromString(sanitizedHtml, "text/html");
  doc.querySelectorAll("script, iframe, object, embed, form, meta[http-equiv]").forEach((el) => {
    el.remove();
  });
  doc.querySelectorAll("[data-dm-remote-src], [data-dm-remote-bg]").forEach((el) => {
    el.removeAttribute("data-dm-remote-src");
    el.removeAttribute("data-dm-remote-bg");
  });
  doc.querySelectorAll("img").forEach((img) => {
    const src = (img.getAttribute("src") ?? "").trim();
    if (/^https?:\/\//i.test(src)) {
      if (allowRemote) {
        img.setAttribute("data-dm-remote-src", src);
      }
      img.removeAttribute("src");
    }
    img.removeAttribute("srcset");
  });
  doc.querySelectorAll("[data-bg]").forEach((el) => {
    const bg = (el.getAttribute("data-bg") ?? "").trim();
    if (allowRemote && /^https?:\/\//i.test(bg)) {
      el.setAttribute("data-dm-remote-bg", bg);
    }
  });
  return doc.body.innerHTML;
}

export function buildReaderSrcDoc(html: string, text: string, allowRemote = false): string {
  const body = html && html.trim()
    ? deferRemoteImages(html, allowRemote)
    : `<pre class="dm-plain">${escapeHtml(text || "（无正文内容）")}</pre>`;

  // Keep a crisp light paper canvas so newsletters with fixed dark ink remain legible in dark mode.
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #1f2937;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.65;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  body { padding: 16px 18px; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
  pre.dm-plain { white-space: pre-wrap; margin: 0; font-family: inherit; font-size: 14px; line-height: 1.7; }
  blockquote { margin: 8px 0 8px 2px; padding: 2px 0 2px 12px; border-left: 3px solid #cbd5e1; color: #475569; }
  a { color: #0064e0; text-decoration: underline; }
</style>
</head>
<body>${body}</body>
</html>`;
}
