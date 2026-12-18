// [INPUT]: Typed IPC calls from api.ts, host DesktopExtensionHost callbacks, and user actions from events.ts.
// [OUTPUT]: Reactive singleton MailController holding UI state, sidecar sync actions, and listener notifications.
// [POS]: Central state & orchestration store for overlay/web; keeps modal/stage rendering decoupled from IPC.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when state transitions or RPC method names change.

import type { DesktopExtensionContext, DesktopExtensionHost } from "../../extensions";
import * as api from "./api";
import { parseAddressList, plainTextToHtml, sortFolders } from "./format";
import type {
  ActiveNav,
  AddAccountState,
  AuthProvider,
  ComposeDraftState,
  EngineStatus,
  FindResult,
  GodwitAccount,
  GodwitAccountInput,
  GodwitDraft,
  GodwitFolder,
  GodwitMessage,
  GodwitView,
  MailEventEnvelope,
  MailModal,
  MailProfileInput,
  MessageSummary,
  OpenedThread,
  ProfileView,
  ProxyPoolOption,
  ThreadPage,
  ThreadSummary,
} from "./types";

const ACTIVE_PROFILE_STORAGE_KEY = "diehao-mail.active-profile";
const PAGE_SIZE = 40;

export interface MailState {
  active: boolean;
  booted: boolean;
  profiles: ProfileView[];
  activeProfileId: string;
  proxyPools: ProxyPoolOption[];
  status: EngineStatus | null;
  providers: AuthProvider[];
  accounts: GodwitAccount[];
  foldersByAccount: Record<number, GodwitFolder[]>;
  collapsedAccounts: Record<number, boolean>;
  unreadByAccount: Record<string, number>;
  starredTotal: number;
  nav: ActiveNav;
  unreadOnly: boolean;
  searchQuery: string;
  searchActive: boolean;
  threads: ThreadSummary[];
  searchHits: MessageSummary[];
  nextCursor: string;
  loadingList: boolean;
  loadingMore: boolean;
  syncing: boolean;
  selectedThreadId: number | null;
  openedThread: OpenedThread | null;
  loadedMessages: Record<number, GodwitMessage>;
  expandedMessages: Record<number, boolean>;
  remoteImagesLoaded: Record<number, boolean>;
  loadingThread: boolean;
  errorBanner: string;
  infoBanner: string;
  modal: MailModal;
}

function makeEmptyAddAccount(): AddAccountState {
  return {
    email: "",
    name: "",
    providerId: "",
    username: "",
    password: "",
    imapHost: "",
    imapPort: "993",
    imapSecurity: "tls",
    smtpHost: "",
    smtpPort: "465",
    smtpSecurity: "tls",
    recvProtocol: "imap",
    sendProtocol: "smtp",
    oauthFlowId: "",
    oauthEmail: "",
    oauthBusy: false,
    customClientId: "",
    customClientSecret: "",
    showAdvanced: false,
    busy: false,
    notice: "",
    error: "",
  };
}

class MailController {
  readonly state: MailState;
  private host: DesktopExtensionHost | null = null;
  private lastCtx: DesktopExtensionContext | null = null;
  private stageListeners = new Set<() => void>();
  private modalListeners = new Set<() => void>();
  private unlistenEvents: (() => void) | null = null;
  private refreshTimer: number | null = null;
  private lastThreadSeq = 0;
  private lastListSeq = 0;
  private activeOAuthAuthUrl = "";

  constructor() {
    let savedProfile = "default";
    try {
      const stored = window.localStorage.getItem(ACTIVE_PROFILE_STORAGE_KEY);
      if (stored && stored.trim()) savedProfile = stored.trim();
    } catch {
      savedProfile = "default";
    }
    this.state = {
      active: false,
      booted: false,
      profiles: [],
      activeProfileId: savedProfile,
      proxyPools: [],
      status: null,
      providers: [],
      accounts: [],
      foldersByAccount: {},
      collapsedAccounts: {},
      unreadByAccount: {},
      starredTotal: 0,
      nav: { kind: "unified", id: "inbox" },
      unreadOnly: false,
      searchQuery: "",
      searchActive: false,
      threads: [],
      searchHits: [],
      nextCursor: "",
      loadingList: false,
      loadingMore: false,
      syncing: false,
      selectedThreadId: null,
      openedThread: null,
      loadedMessages: {},
      expandedMessages: {},
      remoteImagesLoaded: {},
      loadingThread: false,
      errorBanner: "",
      infoBanner: "",
      modal: { kind: "none" },
    };
  }

  get oauthAuthUrl(): string {
    return this.activeOAuthAuthUrl;
  }

  attachHost(host: DesktopExtensionHost): void {
    this.host = host;
    if (!this.unlistenEvents) {
      void api.subscribeMailEvents((payload) => this.handleEvent(payload)).then((fn) => {
        this.unlistenEvents = fn;
      });
    }
  }

  setContext(ctx: DesktopExtensionContext): void {
    this.lastCtx = ctx;
  }

  onStageChange(fn: () => void): () => void {
    this.stageListeners.add(fn);
    return () => this.stageListeners.delete(fn);
  }

  onModalChange(fn: () => void): () => void {
    this.modalListeners.add(fn);
    return () => this.modalListeners.delete(fn);
  }

  toast(msg: string): void {
    if (this.lastCtx) {
      this.lastCtx.showToast(msg);
      return;
    }
    this.state.infoBanner = msg;
    this.emitStage();
  }

  emitStage(): void {
    this.stageListeners.forEach((fn) => fn());
  }

  emitModal(syncHostOverlay = false): void {
    if (syncHostOverlay && this.host) {
      this.host.rerender();
      this.host.syncOverlay();
      return;
    }
    this.modalListeners.forEach((fn) => fn());
  }

  private handleEvent(payload: MailEventEnvelope): void {
    if (payload.profileId !== this.state.activeProfileId || !this.state.active) {
      return;
    }
    const kind = payload.event?.Type ?? "";
    if (kind === "sync.started") {
      this.state.syncing = true;
      this.emitStage();
      return;
    }
    if (kind === "sync.failed") {
      this.state.syncing = false;
      if (payload.event.Error) {
        this.state.errorBanner = `同步失败：${payload.event.Error}`;
      }
      this.emitStage();
      return;
    }
    if (
      kind === "sync.finished" ||
      kind === "message.received" ||
      kind === "messages.changed" ||
      kind === "accounts.changed" ||
      kind === "folders.changed"
    ) {
      if (kind === "sync.finished") {
        this.state.syncing = false;
      }
      if (this.refreshTimer !== null) {
        window.clearTimeout(this.refreshTimer);
      }
      this.refreshTimer = window.setTimeout(() => {
        this.refreshTimer = null;
        void this.refreshAll(true);
      }, 450);
    }
  }

  async onTabSelect(): Promise<void> {
    this.state.active = true;
    await this.boot();
  }

  onTabDeselect(): void {
    this.state.active = false;
  }

  async boot(): Promise<void> {
    try {
      const [profiles, pools] = await Promise.all([api.listProfiles(), api.listProxyPools()]);
      this.state.profiles = profiles;
      this.state.proxyPools = pools;
      if (!profiles.some((p) => p.id === this.state.activeProfileId)) {
        this.state.activeProfileId = profiles[0]?.id ?? "default";
      }
      this.state.booted = true;
      this.emitStage();
      await this.refreshAll(false);
    } catch (err) {
      this.state.errorBanner = api.errorMessage(err);
      this.emitStage();
    }
  }

  activeProfile(): ProfileView | undefined {
    return this.state.profiles.find((p) => p.id === this.state.activeProfileId);
  }

  totalInboxUnread(): number {
    return Object.values(this.state.unreadByAccount).reduce((sum, n) => sum + (n || 0), 0);
  }

  async selectProfile(profileId: string): Promise<void> {
    if (profileId === this.state.activeProfileId) return;
    this.state.activeProfileId = profileId;
    try {
      window.localStorage.setItem(ACTIVE_PROFILE_STORAGE_KEY, profileId);
    } catch {
      // Ignore storage quota errors in restricted webviews.
    }
    this.state.accounts = [];
    this.state.foldersByAccount = {};
    this.state.threads = [];
    this.state.searchHits = [];
    this.state.searchQuery = "";
    this.state.searchActive = false;
    this.state.selectedThreadId = null;
    this.state.openedThread = null;
    this.state.loadedMessages = {};
    this.state.expandedMessages = {};
    this.state.remoteImagesLoaded = {};
    this.state.nav = { kind: "unified", id: "inbox" };
    this.state.errorBanner = "";
    this.state.infoBanner = "";
    this.emitStage();
    await this.refreshAll(false);
  }

  async refreshAll(quiet: boolean): Promise<void> {
    const pid = this.state.activeProfileId;
    if (!quiet) {
      this.state.loadingList = true;
      this.state.errorBanner = "";
      this.emitStage();
    }
    try {
      const [accounts, providers, unread, starred, status, profiles] = await Promise.all([
        api.mailRpc<GodwitAccount[] | null>(pid, "ListAccounts"),
        this.state.providers.length > 0
          ? Promise.resolve(this.state.providers)
          : api.mailRpc<AuthProvider[] | null>(pid, "ListProviders"),
        api.mailRpc<Record<string, number> | null>(pid, "MailboxUnread"),
        api.mailRpc<[Record<string, number> | null, number]>(pid, "StarredCounts"),
        api.getEngineStatus(pid),
        api.listProfiles(),
      ]);
      if (pid !== this.state.activeProfileId) return;
      this.state.accounts = accounts ?? [];
      this.state.providers = providers ?? [];
      this.state.unreadByAccount = unread ?? {};
      this.state.starredTotal = Array.isArray(starred) ? starred[1] ?? 0 : 0;
      this.state.status = status;
      this.state.profiles = profiles;

      const folderEntries = await Promise.all(
        this.state.accounts.map(async (acc) => {
          const list = await api.mailRpc<GodwitFolder[] | null>(pid, "ListFolders", [acc.ID]);
          return [acc.ID, sortFolders(list ?? [])] as const;
        })
      );
      if (pid !== this.state.activeProfileId) return;
      const map: Record<number, GodwitFolder[]> = {};
      for (const [id, list] of folderEntries) {
        map[id] = list;
      }
      this.state.foldersByAccount = map;
      this.emitStage();

      if (this.state.searchActive && this.state.searchQuery.trim()) {
        await this.runSearch(this.state.searchQuery);
      } else {
        await this.loadThreads(false);
      }
      if (this.state.selectedThreadId !== null && !quiet) {
        await this.openThread(this.state.selectedThreadId);
      }
    } catch (err) {
      if (pid !== this.state.activeProfileId) return;
      this.state.errorBanner = api.errorMessage(err);
      this.state.loadingList = false;
      try {
        this.state.status = await api.getEngineStatus(pid);
      } catch {
        // Keep primary RPC error visible.
      }
      this.emitStage();
    }
  }

  private currentView(): GodwitView {
    if (this.state.nav.kind === "unified") {
      return { Unified: this.state.nav.id };
    }
    return { FolderID: this.state.nav.folderId };
  }

  async selectNav(nav: ActiveNav): Promise<void> {
    this.state.nav = nav;
    this.state.searchActive = false;
    this.state.searchQuery = "";
    this.state.searchHits = [];
    this.state.nextCursor = "";
    this.emitStage();
    await this.loadThreads(false);
  }

  toggleUnreadOnly(): void {
    this.state.unreadOnly = !this.state.unreadOnly;
    this.emitStage();
  }

  toggleAccountCollapsed(accountId: number): void {
    this.state.collapsedAccounts[accountId] = !this.state.collapsedAccounts[accountId];
    this.emitStage();
  }

  visibleThreads(): ThreadSummary[] {
    if (!this.state.unreadOnly) return this.state.threads;
    return this.state.threads.filter((t) => t.Unread > 0);
  }

  async loadThreads(append: boolean): Promise<void> {
    const pid = this.state.activeProfileId;
    const seq = ++this.lastListSeq;
    const cursor = append ? this.state.nextCursor : "";
    if (append) {
      this.state.loadingMore = true;
    } else {
      this.state.loadingList = true;
    }
    this.emitStage();
    try {
      const page = await api.mailRpc<ThreadPage>(pid, "ListThreads", [
        this.currentView(),
        cursor,
        PAGE_SIZE,
      ]);
      if (pid !== this.state.activeProfileId || seq !== this.lastListSeq) return;
      const items = page?.Items ?? [];
      this.state.threads = append ? [...this.state.threads, ...items] : items;
      this.state.nextCursor = page?.NextCursor ?? "";
      this.state.errorBanner = "";
    } catch (err) {
      if (pid !== this.state.activeProfileId || seq !== this.lastListSeq) return;
      this.state.errorBanner = api.errorMessage(err);
    } finally {
      if (seq === this.lastListSeq) {
        this.state.loadingList = false;
        this.state.loadingMore = false;
        this.emitStage();
      }
    }
  }

  async runSearch(raw: string): Promise<void> {
    const q = raw.trim();
    this.state.searchQuery = raw;
    if (!q) {
      this.state.searchActive = false;
      this.state.searchHits = [];
      await this.loadThreads(false);
      return;
    }
    const pid = this.state.activeProfileId;
    const seq = ++this.lastListSeq;
    this.state.searchActive = true;
    this.state.loadingList = true;
    this.emitStage();
    try {
      const res = await api.mailRpc<FindResult>(pid, "Find", [
        { Text: q, Kind: "mail", Limit: 50 },
      ]);
      if (pid !== this.state.activeProfileId || seq !== this.lastListSeq) return;
      this.state.searchHits = res?.Mail?.Items ?? [];
      this.state.errorBanner = "";
    } catch (err) {
      if (pid !== this.state.activeProfileId || seq !== this.lastListSeq) return;
      this.state.errorBanner = api.errorMessage(err);
    } finally {
      if (seq === this.lastListSeq) {
        this.state.loadingList = false;
        this.emitStage();
      }
    }
  }

  async openThread(threadId: number, focusMessageId = 0): Promise<void> {
    const pid = this.state.activeProfileId;
    const seq = ++this.lastThreadSeq;
    this.state.selectedThreadId = threadId;
    this.state.loadingThread = true;
    this.state.loadedMessages = {};
    this.state.expandedMessages = {};
    this.state.remoteImagesLoaded = {};
    this.emitStage();
    try {
      const opened = await api.mailRpc<OpenedThread>(pid, "OpenThread", [threadId, focusMessageId]);
      if (pid !== this.state.activeProfileId || seq !== this.lastThreadSeq) return;
      this.state.openedThread = opened;
      const targetId = opened.MessageID || opened.Thread.Messages?.at(-1)?.ID || 0;
      if (targetId > 0) {
        const allowRemote = Boolean(opened.ImagesAllowed);
        const full = await api.mailRpc<GodwitMessage>(pid, "GetMessage", [targetId, allowRemote]);
        if (pid !== this.state.activeProfileId || seq !== this.lastThreadSeq) return;
        this.state.loadedMessages[targetId] = full;
        this.state.expandedMessages[targetId] = true;
        if (allowRemote) {
          this.state.remoteImagesLoaded[targetId] = true;
        }
        if (!(full.Flags ?? []).includes("\\Seen")) {
          void api.mailRpc(pid, "SetFlags", [[targetId], ["\\Seen"], []]).then(() => {
            void this.refreshAll(true);
          });
        }
      }
    } catch (err) {
      if (pid !== this.state.activeProfileId || seq !== this.lastThreadSeq) return;
      this.state.errorBanner = api.errorMessage(err);
    } finally {
      if (seq === this.lastThreadSeq) {
        this.state.loadingThread = false;
        this.emitStage();
      }
    }
  }

  async toggleMessageExpanded(messageId: number): Promise<void> {
    const next = !this.state.expandedMessages[messageId];
    this.state.expandedMessages[messageId] = next;
    this.emitStage();
    if (next && !this.state.loadedMessages[messageId]) {
      try {
        const msg = await api.mailRpc<GodwitMessage>(this.state.activeProfileId, "GetMessage", [
          messageId,
          Boolean(this.state.remoteImagesLoaded[messageId]),
        ]);
        this.state.loadedMessages[messageId] = msg;
        this.emitStage();
      } catch (err) {
        this.toast(api.errorMessage(err));
      }
    }
  }

  async loadRemoteImages(messageId: number): Promise<void> {
    try {
      const msg = await api.mailRpc<GodwitMessage>(this.state.activeProfileId, "GetMessage", [
        messageId,
        true,
      ]);
      this.state.loadedMessages[messageId] = msg;
      this.state.remoteImagesLoaded[messageId] = true;
      this.emitStage();
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  private selectedMessageIds(): number[] {
    return (this.state.openedThread?.Thread.Messages ?? []).map((m) => m.ID);
  }

  async toggleSelectedRead(): Promise<void> {
    const msgs = this.state.openedThread?.Thread.Messages ?? [];
    if (msgs.length === 0) return;
    const anyUnread = msgs.some((m) => !(m.Flags ?? []).includes("\\Seen"));
    const ids = msgs.map((m) => m.ID);
    try {
      await api.mailRpc(this.state.activeProfileId, "SetFlags", [
        ids,
        anyUnread ? ["\\Seen"] : [],
        anyUnread ? [] : ["\\Seen"],
      ]);
      this.toast(anyUnread ? "已标记为已读" : "已标记为未读");
      await this.refreshAll(true);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async toggleSelectedStar(): Promise<void> {
    const msgs = this.state.openedThread?.Thread.Messages ?? [];
    if (msgs.length === 0) return;
    const anyStarred = msgs.some((m) => (m.Flags ?? []).includes("\\Flagged"));
    const targetId = msgs.at(-1)!.ID;
    try {
      await api.mailRpc(this.state.activeProfileId, "SetFlags", [
        anyStarred ? this.selectedMessageIds() : [targetId],
        anyStarred ? [] : ["\\Flagged"],
        anyStarred ? ["\\Flagged"] : [],
      ]);
      this.toast(anyStarred ? "已取消星标" : "已添加星标");
      if (this.state.selectedThreadId !== null) {
        await this.openThread(this.state.selectedThreadId);
      }
      await this.refreshAll(true);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async archiveSelected(): Promise<void> {
    const tid = this.state.selectedThreadId;
    if (tid === null) return;
    try {
      await api.mailRpc(this.state.activeProfileId, "ArchiveThreads", [[tid]]);
      this.state.selectedThreadId = null;
      this.state.openedThread = null;
      this.toast("已归档会话");
      await this.refreshAll(false);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async deleteSelected(): Promise<void> {
    const ids = this.selectedMessageIds();
    if (ids.length === 0) return;
    try {
      await api.mailRpc(this.state.activeProfileId, "Delete", [ids]);
      this.state.selectedThreadId = null;
      this.state.openedThread = null;
      this.toast("已移至回收站");
      await this.refreshAll(false);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async syncAll(): Promise<void> {
    const realAccounts = this.state.accounts.filter((a) => a.Kind !== "local_archive");
    if (realAccounts.length === 0) {
      await this.refreshAll(false);
      return;
    }
    this.state.syncing = true;
    this.state.errorBanner = "";
    this.emitStage();
    const pid = this.state.activeProfileId;
    const errors: string[] = [];
    await Promise.all(
      realAccounts.map(async (acc) => {
        try {
          await api.mailRpc(pid, "SyncNow", [acc.ID]);
        } catch (err) {
          errors.push(`${acc.Email}: ${api.errorMessage(err)}`);
        }
      })
    );
    this.state.syncing = false;
    if (errors.length > 0) {
      this.state.errorBanner = errors.join("；");
    } else {
      this.toast("同步完成");
    }
    await this.refreshAll(true);
  }

  async saveAttachment(attachmentId: number, filename: string): Promise<void> {
    try {
      const saved = await api.saveAttachment(this.state.activeProfileId, attachmentId, filename);
      if (saved) {
        this.toast(`已保存到 ${saved}`);
      }
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  closeModal(): boolean {
    if (this.state.modal.kind === "none") return false;
    this.state.modal = { kind: "none" };
    this.activeOAuthAuthUrl = "";
    this.emitModal(true);
    return true;
  }

  async openCompose(
    mode: "new" | "reply" | "reply_all" | "forward",
    sourceMessageId = 0
  ): Promise<void> {
    const sendable = this.state.accounts.filter((a) => a.Kind !== "local_archive" && !a.ReceiveOnly);
    if (sendable.length === 0) {
      this.toast("请先添加一个支持发信的邮箱账号");
      this.openAddAccount();
      return;
    }
    const defaultAcc =
      sendable.find((a) => a.ID === this.state.threads.find((t) => t.ID === this.state.selectedThreadId)?.AccountID) ??
      sendable.find((a) => a.IsDefault) ??
      sendable[0];

    const draft: ComposeDraftState = {
      draftId: null,
      accountId: defaultAcc.ID,
      mode,
      sourceMessageId,
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      bodyText: "",
      quotedHtml: "",
      attachments: [],
      showCcBcc: false,
      busy: true,
      error: "",
    };
    this.state.modal = { kind: "compose", data: draft };
    this.emitModal(true);

    try {
      const created = await api.mailRpc<GodwitDraft>(this.state.activeProfileId, "NewDraft", [
        defaultAcc.ID,
        mode,
        sourceMessageId,
      ]);
      if (this.state.modal.kind !== "compose") return;
      draft.draftId = created.ID;
      draft.to = (created.To ?? []).join(", ");
      draft.cc = (created.Cc ?? []).join(", ");
      draft.bcc = (created.Bcc ?? []).join(", ");
      draft.showCcBcc = Boolean(draft.cc || draft.bcc);
      draft.subject = created.Subject ?? "";
      draft.quotedHtml = created.HTML ?? "";
      draft.attachments = created.Attachments ?? [];
      draft.busy = false;
      this.emitModal(false);
    } catch (err) {
      if (this.state.modal.kind !== "compose") return;
      draft.busy = false;
      draft.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  private buildDraftHtml(d: ComposeDraftState): string {
    const typed = plainTextToHtml(d.bodyText);
    if (!d.quotedHtml.trim()) return typed;
    return `${typed}<br />${d.quotedHtml}`;
  }

  async saveComposeDraft(silent = false): Promise<GodwitDraft | null> {
    if (this.state.modal.kind !== "compose") return null;
    const d = this.state.modal.data;
    d.busy = true;
    d.error = "";
    this.emitModal(false);
    try {
      const payload = {
        ID: d.draftId ?? 0,
        AccountID: d.accountId,
        Mode: d.mode,
        SourceMessageID: d.sourceMessageId,
        To: parseAddressList(d.to),
        Cc: parseAddressList(d.cc),
        Bcc: parseAddressList(d.bcc),
        Subject: d.subject,
        HTML: this.buildDraftHtml(d),
      };
      const saved = await api.mailRpc<GodwitDraft>(this.state.activeProfileId, "SaveDraft", [
        payload,
      ]);
      d.draftId = saved.ID;
      d.attachments = saved.Attachments ?? d.attachments;
      if (!silent) this.toast("草稿已保存");
      return saved;
    } catch (err) {
      d.error = api.errorMessage(err);
      return null;
    } finally {
      d.busy = false;
      this.emitModal(false);
    }
  }

  async sendCompose(): Promise<void> {
    if (this.state.modal.kind !== "compose") return;
    const d = this.state.modal.data;
    if (parseAddressList(d.to).length === 0 && parseAddressList(d.cc).length === 0 && parseAddressList(d.bcc).length === 0) {
      d.error = "请至少填写一位收件人";
      this.emitModal(false);
      return;
    }
    const saved = await this.saveComposeDraft(true);
    if (!saved) return;
    d.busy = true;
    this.emitModal(false);
    try {
      await api.mailRpc(this.state.activeProfileId, "Send", [saved.ID]);
      this.toast("邮件已发送");
      this.closeModal();
      void this.refreshAll(true);
    } catch (err) {
      d.busy = false;
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  async discardCompose(): Promise<void> {
    if (this.state.modal.kind !== "compose") return;
    const draftId = this.state.modal.data.draftId;
    if (draftId) {
      try {
        await api.mailRpc(this.state.activeProfileId, "DeleteDraft", [draftId]);
      } catch {
        // Ignore already-deleted draft on close.
      }
    }
    this.closeModal();
  }

  async addComposeAttachment(): Promise<void> {
    if (this.state.modal.kind !== "compose") return;
    const d = this.state.modal.data;
    if (!d.draftId) {
      const saved = await this.saveComposeDraft(true);
      if (!saved) return;
    }
    try {
      const staged = await api.pickAndStageAttachment(this.state.activeProfileId);
      if (!staged || !d.draftId) return;
      await api.mailRpc(this.state.activeProfileId, "AddAttachment", [d.draftId, staged.path, false]);
      const refreshed = await api.mailRpc<GodwitDraft>(this.state.activeProfileId, "GetDraft", [
        d.draftId,
      ]);
      d.attachments = refreshed.Attachments ?? [];
      this.emitModal(false);
    } catch (err) {
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  async removeComposeAttachment(attachmentId: number): Promise<void> {
    if (this.state.modal.kind !== "compose") return;
    const d = this.state.modal.data;
    if (!d.draftId) return;
    try {
      await api.mailRpc(this.state.activeProfileId, "RemoveAttachment", [d.draftId, attachmentId]);
      d.attachments = d.attachments.filter((a) => a.ID !== attachmentId);
      this.emitModal(false);
    } catch (err) {
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  openAddAccount(): void {
    this.activeOAuthAuthUrl = "";
    this.state.modal = { kind: "add-account", data: makeEmptyAddAccount() };
    this.emitModal(true);
  }

  applyProviderPreset(providerId: string): void {
    if (this.state.modal.kind !== "add-account") return;
    const d = this.state.modal.data;
    d.providerId = providerId;
    const prov = this.state.providers.find((p) => p.ID === providerId);
    if (!prov) {
      this.emitModal(false);
      return;
    }
    const entries = prov.Entries ?? [];
    const recv = entries.find((e) => e.Protocol === "imap" || e.Protocol === "graph") ?? entries[0];
    const send = entries.find((e) => e.Protocol === "smtp") ?? recv;
    if (recv) {
      d.recvProtocol = recv.Protocol || "imap";
      d.imapHost = recv.Host || "";
      d.imapPort = String(recv.Port || 993);
      d.imapSecurity = recv.Security || "tls";
    }
    if (send) {
      d.sendProtocol = send.Protocol || "smtp";
      d.smtpHost = send.Host || "";
      d.smtpPort = String(send.Port || 465);
      d.smtpSecurity = send.Security || "tls";
    }
    this.emitModal(false);
  }

  async detectProvider(): Promise<void> {
    if (this.state.modal.kind !== "add-account") return;
    const d = this.state.modal.data;
    const email = d.email.trim();
    if (!email.includes("@")) return;
    try {
      const [prov] = await api.mailRpc<[AuthProvider, string]>(
        this.state.activeProfileId,
        "DetectProvider",
        [email]
      );
      if (this.state.modal.kind !== "add-account") return;
      if (prov && prov.ID) {
        if (!this.state.providers.some((p) => p.ID === prov.ID)) {
          this.state.providers.push(prov);
        }
        this.applyProviderPreset(prov.ID);
        d.notice = `已自动识别服务商：${prov.Name || prov.ID}`;
      } else {
        d.showAdvanced = true;
        d.notice = "未匹配到常见服务商，请手动填写 IMAP / SMTP 服务器";
      }
      this.emitModal(false);
    } catch (err) {
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  async startOAuth(): Promise<void> {
    if (this.state.modal.kind !== "add-account") return;
    const d = this.state.modal.data;
    const prov = this.state.providers.find((p) => p.ID === d.providerId);
    if (!prov || !prov.OAuth) {
      d.error = "当前服务商不支持浏览器 OAuth 登录，请使用密码或授权码";
      this.emitModal(false);
      return;
    }
    const client =
      d.customClientId.trim()
        ? { ID: d.customClientId.trim(), Secret: d.customClientSecret.trim() }
        : !prov.OAuth.ClientID && prov.OAuth.Public
          ? { ID: prov.OAuth.Public.ID, Secret: prov.OAuth.Public.Secret }
          : {};
    d.oauthBusy = true;
    d.error = "";
    d.notice = "正在启动授权流程...";
    this.emitModal(false);
    try {
      const [flowId, authUrl] = await api.mailRpc<[string, string]>(
        this.state.activeProfileId,
        "BeginOAuth",
        [prov.ID, d.email.trim(), client]
      );
      this.activeOAuthAuthUrl = authUrl;
      d.notice = "已生成授权链接。如需防指纹/代理串号，请点「复制链接」到独立代理浏览器完成登录。";
      this.emitModal(false);
      const signedEmail = await api.mailRpc<string>(this.state.activeProfileId, "AwaitOAuth", [
        flowId,
      ]);
      if (this.state.modal.kind !== "add-account") return;
      d.oauthFlowId = flowId;
      d.oauthEmail = signedEmail;
      if (signedEmail) d.email = signedEmail;
      d.oauthBusy = false;
      d.notice = `授权成功：${signedEmail}，点击下方「添加邮箱」完成保存`;
      this.emitModal(false);
    } catch (err) {
      if (this.state.modal.kind !== "add-account") return;
      d.oauthBusy = false;
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  private buildAccountInput(d: AddAccountState): GodwitAccountInput {
    return {
      Email: d.email.trim(),
      Name: d.name.trim() || undefined,
      Username: d.username.trim() || undefined,
      Password: d.oauthFlowId ? undefined : d.password,
      Provider: d.providerId || undefined,
      OAuthFlowID: d.oauthFlowId || undefined,
      Receiving: {
        Protocol: d.recvProtocol || "imap",
        Host: d.imapHost.trim(),
        Port: Number.parseInt(d.imapPort, 10) || 993,
        Security: d.imapSecurity || "tls",
      },
      Sending: {
        Protocol: d.sendProtocol || "smtp",
        Host: d.smtpHost.trim(),
        Port: Number.parseInt(d.smtpPort, 10) || 465,
        Security: d.smtpSecurity || "tls",
      },
    };
  }

  async submitAddAccount(testOnly: boolean): Promise<void> {
    if (this.state.modal.kind !== "add-account") return;
    const d = this.state.modal.data;
    if (!d.email.trim().includes("@")) {
      d.error = "请输入有效的邮箱地址";
      this.emitModal(false);
      return;
    }
    if (!d.oauthFlowId && !d.password) {
      d.error = "请填写密码/授权码，或先完成 OAuth 授权";
      this.emitModal(false);
      return;
    }
    d.busy = true;
    d.error = "";
    d.notice = testOnly ? "正在测试连接..." : "正在验证并添加邮箱...";
    this.emitModal(false);
    try {
      const input = this.buildAccountInput(d);
      if (testOnly) {
        await api.mailRpc(this.state.activeProfileId, "CheckAccount", [input]);
        d.busy = false;
        d.notice = "连接测试通过，可以点击「添加邮箱」保存";
        this.emitModal(false);
        return;
      }
      await api.mailRpc<GodwitAccount>(this.state.activeProfileId, "AddAccount", [input]);
      this.toast(`已添加邮箱 ${input.Email}`);
      this.closeModal();
      await this.refreshAll(false);
    } catch (err) {
      if (this.state.modal.kind !== "add-account") return;
      d.busy = false;
      d.notice = "";
      d.error = api.errorMessage(err);
      this.emitModal(false);
    }
  }

  openAccountsModal(): void {
    this.state.modal = { kind: "accounts", confirmRemoveId: null, busy: false, error: "" };
    this.emitModal(true);
  }

  async removeAccount(accountId: number): Promise<void> {
    if (this.state.modal.kind !== "accounts") return;
    this.state.modal.busy = true;
    this.state.modal.error = "";
    this.emitModal(false);
    try {
      await api.mailRpc(this.state.activeProfileId, "RemoveAccount", [accountId]);
      this.state.modal.confirmRemoveId = null;
      this.toast("已移除邮箱账号");
      await this.refreshAll(false);
    } catch (err) {
      this.state.modal.error = api.errorMessage(err);
    } finally {
      if (this.state.modal.kind === "accounts") {
        this.state.modal.busy = false;
        this.emitModal(false);
      }
    }
  }

  async openProfilesModal(): Promise<void> {
    const [profiles, pools] = await Promise.all([api.listProfiles(), api.listProxyPools()]);
    this.state.profiles = profiles;
    this.state.proxyPools = pools;
    this.state.modal = {
      kind: "profiles",
      data: {
        editingId: null,
        creating: false,
        name: "",
        proxyMode: "system",
        proxyUrl: "",
        proxyPoolId: pools[0]?.id ?? "",
        busy: false,
        error: "",
        confirmDeleteId: null,
      },
    };
    this.emitModal(true);
  }

  startCreateProfile(): void {
    if (this.state.modal.kind !== "profiles") return;
    const d = this.state.modal.data;
    d.creating = true;
    d.editingId = null;
    d.name = "";
    d.proxyMode = "system";
    d.proxyUrl = "";
    d.proxyPoolId = this.state.proxyPools[0]?.id ?? "";
    d.error = "";
    this.emitModal(false);
  }

  startEditProfile(profileId: string): void {
    if (this.state.modal.kind !== "profiles") return;
    const target = this.state.profiles.find((p) => p.id === profileId);
    if (!target) return;
    const d = this.state.modal.data;
    d.creating = false;
    d.editingId = target.id;
    d.name = target.name;
    d.proxyMode = target.proxyMode;
    d.proxyUrl = target.proxyUrl ?? "";
    d.proxyPoolId = target.proxyPoolId ?? this.state.proxyPools[0]?.id ?? "";
    d.error = "";
    this.emitModal(false);
  }

  cancelProfileForm(): void {
    if (this.state.modal.kind !== "profiles") return;
    const d = this.state.modal.data;
    d.creating = false;
    d.editingId = null;
    d.error = "";
    this.emitModal(false);
  }

  async saveProfileForm(): Promise<void> {
    if (this.state.modal.kind !== "profiles") return;
    const d = this.state.modal.data;
    const input: MailProfileInput = {
      name: d.name.trim(),
      proxyMode: d.proxyMode,
      proxyUrl: d.proxyMode === "custom" ? d.proxyUrl.trim() : null,
      proxyPoolId: d.proxyMode === "pool" ? d.proxyPoolId.trim() : null,
    };
    d.busy = true;
    d.error = "";
    this.emitModal(false);
    try {
      const updated = d.editingId
        ? await api.updateProfile(d.editingId, input)
        : await api.createProfile(input);
      this.state.profiles = updated;
      const editedActive = d.editingId === this.state.activeProfileId;
      d.creating = false;
      d.editingId = null;
      this.toast(editedActive ? "空间已更新，下次请求将按新代理重启引擎" : "邮箱空间已保存");
      this.emitStage();
      this.emitModal(false);
      if (editedActive) {
        await this.refreshAll(false);
      }
    } catch (err) {
      d.error = api.errorMessage(err);
      this.emitModal(false);
    } finally {
      if (this.state.modal.kind === "profiles") {
        d.busy = false;
        this.emitModal(false);
      }
    }
  }

  async deleteProfile(profileId: string): Promise<void> {
    if (this.state.modal.kind !== "profiles") return;
    const d = this.state.modal.data;
    d.busy = true;
    d.error = "";
    this.emitModal(false);
    try {
      const list = await api.deleteProfile(profileId);
      api.clearMediaCacheForProfile(profileId);
      this.state.profiles = list;
      d.confirmDeleteId = null;
      this.toast("已删除邮箱空间");
      if (this.state.activeProfileId === profileId) {
        await this.selectProfile(list[0]?.id ?? "default");
      } else {
        this.emitStage();
      }
    } catch (err) {
      d.error = api.errorMessage(err);
    } finally {
      if (this.state.modal.kind === "profiles") {
        d.busy = false;
        this.emitModal(false);
      }
    }
  }

  async restartProfileEngine(profileId: string): Promise<void> {
    try {
      const status = await api.restartEngine(profileId);
      this.state.profiles = await api.listProfiles();
      if (profileId === this.state.activeProfileId) {
        this.state.status = status;
        await this.refreshAll(false);
      }
      this.toast("邮箱引擎已重启");
      this.emitModal(false);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async openExternal(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    try {
      await api.openExternalUrl(url);
    } catch (err) {
      this.toast(api.errorMessage(err));
    }
  }

  async copyText(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast(`已复制${label}`);
    } catch {
      this.toast(`复制${label}失败，请手动复制`);
    }
  }
}

export const mailController = new MailController();
