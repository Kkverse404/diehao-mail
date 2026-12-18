// [INPUT]: Upstream Diehao DesktopExtension contract (src/extensions/index.ts) and ./styles.css.
// [OUTPUT]: Default DesktopExtension ("diehao-mail") mounting a persistent 3-pane mail tab and modals.
// [POS]: Entrypoint injected at src/extensions/local/index.ts; preserves DOM across host snapshot refreshes.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md whenever DesktopExtension signatures change.

import type { DesktopExtension, DesktopExtensionContext, DesktopExtensionTab } from "../../extensions";
import { bindModalEvents, bindStageEvents, hydrateStageMedia, patchMountedModal } from "./events";
import { renderMailModal } from "./modals";
import { renderMailStageInner } from "./render";
import { mailController } from "./state";
import "./styles.css";

const TAB_ID = "mail";
const MOUNT_ID = "dm-stage-mount";

let persistentStage: HTMLDivElement | null = null;
let lastOverlayClass = "modal-overlay";
let subscriptionsWired = false;

function ensureStageElement(): HTMLDivElement {
  if (!persistentStage) {
    persistentStage = document.createElement("div");
    persistentStage.id = "dm-stage";
    persistentStage.className = "dm-stage";
    bindStageEvents(persistentStage);
  }
  return persistentStage;
}

function repaintStage(): void {
  const stage = ensureStageElement();
  const activeEl = document.activeElement as HTMLInputElement | null;
  const keepSearchFocus = activeEl?.id === "dm-search-input";
  const selStart = keepSearchFocus ? activeEl.selectionStart : null;
  const selEnd = keepSearchFocus ? activeEl.selectionEnd : null;

  const listScroll = stage.querySelector<HTMLElement>("#dm-thread-scroll")?.scrollTop ?? 0;
  const readerScroll = stage.querySelector<HTMLElement>("#dm-reader-scroll")?.scrollTop ?? 0;

  stage.innerHTML = renderMailStageInner(mailController.state);

  const nextList = stage.querySelector<HTMLElement>("#dm-thread-scroll");
  if (nextList) nextList.scrollTop = listScroll;
  const nextReader = stage.querySelector<HTMLElement>("#dm-reader-scroll");
  if (nextReader) nextReader.scrollTop = readerScroll;

  if (keepSearchFocus) {
    const nextSearch = stage.querySelector<HTMLInputElement>("#dm-search-input");
    if (nextSearch) {
      nextSearch.focus();
      if (selStart !== null && selEnd !== null) {
        nextSearch.setSelectionRange(selStart, selEnd);
      }
    }
  }
  hydrateStageMedia(stage);
}

function mountStageIfPresent(): void {
  const mount = document.getElementById(MOUNT_ID);
  if (!mount) return;
  const stage = ensureStageElement();
  if (stage.parentElement !== mount) {
    mount.replaceChildren(stage);
    if (!stage.childNodes.length) {
      repaintStage();
    } else {
      hydrateStageMedia(stage);
    }
  }
}

function mountModalEventsIfPresent(): void {
  const overlay = document.getElementById("dm-modal-overlay");
  if (overlay) {
    bindModalEvents(overlay);
  }
}

const mailTab: DesktopExtensionTab = {
  id: TAB_ID,
  label: () => "邮箱",
  searchPlaceholder: () => "搜索邮件...",
  plusTitle: () => "写邮件",
  hidesNativeWebview: true,
  fullWidthStage: true,
  onSelect(ctx: DesktopExtensionContext) {
    mailController.setContext(ctx);
    lastOverlayClass = ctx.modalOverlayClass();
    void mailController.onTabSelect();
  },
  onDeselect() {
    mailController.onTabDeselect();
  },
  renderList: () => "",
  renderStage(ctx: DesktopExtensionContext) {
    mailController.setContext(ctx);
    lastOverlayClass = ctx.modalOverlayClass();
    return `<div id="${MOUNT_ID}" style="width:100%;height:100%;min-height:0;min-width:0;display:flex;"></div>`;
  },
  onPlusClick(ctx: DesktopExtensionContext) {
    mailController.setContext(ctx);
    void mailController.openCompose("new");
  },
};

const diehaoMailExtension: DesktopExtension = {
  id: "diehao-mail",
  preservedInputIds: [
    "dm-search-input",
    "dm-c-to",
    "dm-c-cc",
    "dm-c-bcc",
    "dm-c-subject",
    "dm-c-body",
    "dm-a-email",
    "dm-a-name",
    "dm-a-pass",
    "dm-a-user",
    "dm-p-name",
    "dm-p-url",
  ],
  desktopTabs: [mailTab],
  init(host) {
    mailController.attachHost(host);
    if (!subscriptionsWired) {
      subscriptionsWired = true;
      mailController.onStageChange(repaintStage);
      mailController.onModalChange(() => patchMountedModal(lastOverlayClass));
    }
  },
  isModalOpen: () => mailController.state.modal.kind !== "none",
  closeModal: () => mailController.closeModal(),
  renderModal(ctx) {
    mailController.setContext(ctx);
    lastOverlayClass = ctx.modalOverlayClass();
    return renderMailModal(mailController.state, lastOverlayClass, mailController.oauthAuthUrl);
  },
  bindEvents(ctx) {
    mailController.setContext(ctx);
    lastOverlayClass = ctx.modalOverlayClass();
    mountStageIfPresent();
    mountModalEventsIfPresent();
  },
  patchOnSnapshot(_prev, ctx) {
    // Keep the persistent mail DOM and open iframes untouched during unrelated host snapshots.
    return ctx.activeTab === TAB_ID && !ctx.hasOverlayModal;
  },
  commandPaletteItems(_ctx, query) {
    const q = query.trim().toLowerCase();
    const items = [
      { label: "打开邮箱", tag: "邮箱", action: "dm:open" },
      { label: "写新邮件", tag: "邮箱", action: "dm:compose" },
      { label: "管理邮箱空间与代理（叠号）", tag: "邮箱", action: "dm:profiles" },
    ];
    if (!q) return items;
    return items.filter(
      (item) => item.label.toLowerCase().includes(q) || "mail email godwit 邮箱".includes(q)
    );
  },
  handleCommandAction(action, _payload, ctx) {
    if (!action.startsWith("dm:")) return false;
    mailController.setContext(ctx);
    ctx.setActiveTab(TAB_ID);
    if (action === "dm:compose") {
      void mailController.openCompose("new");
    } else if (action === "dm:profiles") {
      void mailController.openProfilesModal();
    }
    return true;
  },
};

export default diehaoMailExtension;
