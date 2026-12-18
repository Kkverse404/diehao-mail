// [INPUT]: Tauri @tauri-apps/api invoke/event helpers and profile-scoped command parameters.
// [OUTPUT]: Typed RPC, profile, media (with bounded LRU cache), attachment, and event listener helpers.
// [POS]: Sole transport layer in overlay/web; keeps sidecar tokens and HTTP calls inside Rust IPC.
// [PROTOCOL]: Update this header, overlay/rust/commands.txt, and overlay/web/CLAUDE.md on command changes.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  EngineStatus,
  MailEventEnvelope,
  MailProfileInput,
  ProfileView,
  ProxyPoolOption,
  StagedAttachment,
} from "./types";

const PLUGIN = "plugin:pro";
const MAX_MEDIA_CACHE = 240;

const mediaCache = new Map<string, string | null>();
const mediaInflight = new Map<string, Promise<string | null>>();

function putMediaCache(key: string, value: string | null): void {
  if (mediaCache.has(key)) {
    mediaCache.delete(key);
  }
  mediaCache.set(key, value);
  if (mediaCache.size > MAX_MEDIA_CACHE) {
    const oldest = mediaCache.keys().next().value;
    if (oldest !== undefined) {
      mediaCache.delete(oldest);
    }
  }
}

export function clearMediaCacheForProfile(profileId: string): void {
  const prefix = `${profileId}|`;
  for (const key of Array.from(mediaCache.keys())) {
    if (key.startsWith(prefix)) {
      mediaCache.delete(key);
    }
  }
}

export function listProfiles(): Promise<ProfileView[]> {
  return invoke<ProfileView[]>(`${PLUGIN}|mail_list_profiles`);
}

export function createProfile(input: MailProfileInput): Promise<ProfileView[]> {
  return invoke<ProfileView[]>(`${PLUGIN}|mail_create_profile`, { input });
}

export function updateProfile(id: string, input: MailProfileInput): Promise<ProfileView[]> {
  return invoke<ProfileView[]>(`${PLUGIN}|mail_update_profile`, { id, input });
}

export function deleteProfile(id: string): Promise<ProfileView[]> {
  return invoke<ProfileView[]>(`${PLUGIN}|mail_delete_profile`, { id });
}

export function getEngineStatus(profileId: string): Promise<EngineStatus> {
  return invoke<EngineStatus>(`${PLUGIN}|mail_status`, { profileId });
}

export function restartEngine(profileId: string): Promise<EngineStatus> {
  return invoke<EngineStatus>(`${PLUGIN}|mail_restart`, { profileId });
}

export function listProxyPools(): Promise<ProxyPoolOption[]> {
  return invoke<ProxyPoolOption[]>(`${PLUGIN}|mail_list_proxy_pools`);
}

export function mailRpc<T>(profileId: string, method: string, params: unknown[] = []): Promise<T> {
  return invoke<T>(`${PLUGIN}|mail_rpc`, { profileId, method, params });
}

export function getCachedMedia(
  profileId: string,
  kind: "image" | "avatar_msg" | "avatar_addr",
  value: string
): string | null | undefined {
  return mediaCache.get(`${profileId}|${kind}|${value}`);
}

export async function fetchMedia(
  profileId: string,
  kind: "image" | "avatar_msg" | "avatar_addr",
  value: string
): Promise<string | null> {
  const key = `${profileId}|${kind}|${value}`;
  if (mediaCache.has(key)) {
    return mediaCache.get(key) ?? null;
  }
  const existing = mediaInflight.get(key);
  if (existing) {
    return existing;
  }
  const task = invoke<string | null>(`${PLUGIN}|mail_fetch_media`, { profileId, kind, value })
    .then((res) => {
      putMediaCache(key, res ?? null);
      return res ?? null;
    })
    .catch(() => {
      putMediaCache(key, null);
      return null;
    })
    .finally(() => {
      mediaInflight.delete(key);
    });
  mediaInflight.set(key, task);
  return task;
}

export function saveAttachment(
  profileId: string,
  attachmentId: number,
  filename: string
): Promise<string | null> {
  return invoke<string | null>(`${PLUGIN}|mail_save_attachment`, {
    profileId,
    attachmentId,
    filename,
  });
}

export function pickAndStageAttachment(profileId: string): Promise<StagedAttachment | null> {
  return invoke<StagedAttachment | null>(`${PLUGIN}|mail_pick_and_stage_attachment`, {
    profileId,
  });
}

export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>("open_external_url", { url });
}

export function subscribeMailEvents(
  handler: (payload: MailEventEnvelope) => void
): Promise<UnlistenFn> {
  return listen<MailEventEnvelope>("diehao-mail://event", (ev) => {
    handler(ev.payload);
  });
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message;
  }
  const text = String(err ?? "").trim();
  return text || "操作失败，请稍后重试";
}
