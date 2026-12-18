// [INPUT]: Persistent #dm-stage element, host #dm-modal-overlay element, and MailController actions.
// [OUTPUT]: Delegated click/input/change bindings plus iframe auto-resize, link interception, and media hydration.
// [POS]: DOM interaction layer bridging rendered HTML strings to MailController without leaking listeners.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when data-dm-* attributes or hydration hooks change.

import { fetchMedia } from "./api";
import { escapeHtml } from "./format";
import { renderMailModal } from "./modals";
import { mailController } from "./state";
import type { ProxyMode } from "./types";

let searchTimer: number | null = null;
const boundStages = new WeakSet<HTMLElement>();
const boundModals = new WeakSet<HTMLElement>();

export function hydrateStageMedia(root: HTMLElement): void {
  const profileId = mailController.state.activeProfileId;

  root.querySelectorAll<HTMLElement>("[data-dm-avatar-kind][data-dm-avatar-key]").forEach((el) => {
    const kind = el.dataset.dmAvatarKind as "avatar_msg" | "avatar_addr";
    const key = el.dataset.dmAvatarKey ?? "";
    if (!key) return;
    delete el.dataset.dmAvatarKey;
    void fetchMedia(profileId, kind, key).then((dataUrl) => {
      if (!dataUrl || !el.isConnected) return;
      el.innerHTML = `<img src="${escapeHtml(dataUrl)}" alt="" />`;
      el.style.background = "transparent";
    });
  });

  root.querySelectorAll<HTMLIFrameElement>("iframe[data-dm-msg-frame]").forEach((frame) => {
    if (frame.dataset.dmFrameBound === "1") return;
    frame.dataset.dmFrameBound = "1";

    let wiredDoc: Document | null = null;
    const msgId = Number.parseInt(frame.dataset.dmMsgFrame ?? "0", 10) || 0;
    const allowRemote = Boolean(mailController.state.remoteImagesLoaded[msgId]);

    const wire = (): void => {
      const doc = frame.contentDocument;
      if (!doc || !doc.body || wiredDoc === doc) return;
      wiredDoc = doc;

      const resize = (): void => {
        if (!frame.isConnected || !doc.documentElement) return;
        const h = Math.max(120, Math.min(20000, Math.ceil(doc.documentElement.scrollHeight) + 12));
        if (Math.abs(frame.clientHeight - h) > 2) {
          frame.style.height = `${h}px`;
        }
      };

      doc.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        const link = target?.closest<HTMLAnchorElement>("a[href]");
        if (!link) return;
        const href = (link.getAttribute("href") ?? "").trim();
        ev.preventDefault();
        if (/^https?:\/\//i.test(href)) {
          void mailController.openExternal(href);
        }
      });

      if (allowRemote) {
        doc.querySelectorAll<HTMLImageElement>("img[data-dm-remote-src]").forEach((img) => {
          const url = img.getAttribute("data-dm-remote-src") ?? "";
          img.removeAttribute("data-dm-remote-src");
          if (!/^https?:\/\//i.test(url)) return;
          void fetchMedia(profileId, "image", url).then((dataUrl) => {
            if (!dataUrl || !img.isConnected) return;
            img.addEventListener("load", resize, { once: true });
            img.src = dataUrl;
          });
        });

        doc.querySelectorAll<HTMLElement>("[data-dm-remote-bg]").forEach((node) => {
          const url = node.getAttribute("data-dm-remote-bg") ?? "";
          node.removeAttribute("data-dm-remote-bg");
          if (!/^https?:\/\//i.test(url)) return;
          void fetchMedia(profileId, "image", url).then((dataUrl) => {
            if (!dataUrl || !node.isConnected) return;
            node.style.backgroundImage = `url("${dataUrl}")`;
            resize();
          });
        });
      }

      resize();
      window.setTimeout(resize, 120);
    };

    frame.addEventListener("load", wire);
    if (frame.contentDocument?.readyState === "complete" && frame.contentDocument.body?.childNodes.length) {
      wire();
    }
  });
}

export function bindStageEvents(stageEl: HTMLElement): void {
  if (boundStages.has(stageEl)) return;
  boundStages.add(stageEl);

  stageEl.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const btn = target.closest<HTMLElement>("[data-dm-action]");
    if (btn) {
      const action = btn.dataset.dmAction;
      switch (action) {
        case "open-profiles":
          void mailController.openProfilesModal();
          return;
        case "open-accounts":
          mailController.openAccountsModal();
          return;
        case "add-account":
          mailController.openAddAccount();
          return;
        case "compose-new":
          void mailController.openCompose("new");
          return;
        case "sync-all":
          void mailController.syncAll();
          return;
        case "toggle-unread":
          mailController.toggleUnreadOnly();
          return;
        case "clear-search":
          void mailController.runSearch("");
          return;
        case "load-more":
          void mailController.loadThreads(true);
          return;
        case "archive-thread":
          void mailController.archiveSelected();
          return;
        case "toggle-read":
          void mailController.toggleSelectedRead();
          return;
        case "toggle-star":
          void mailController.toggleSelectedStar();
          return;
        case "delete-thread":
          void mailController.deleteSelected();
          return;
        case "restart-engine":
          void mailController.restartProfileEngine(mailController.state.activeProfileId);
          return;
      }
    }

    const profBtn = target.closest<HTMLElement>("[data-dm-select-profile]");
    if (profBtn?.dataset.dmSelectProfile) {
      void mailController.selectProfile(profBtn.dataset.dmSelectProfile);
      return;
    }

    const unifiedBtn = target.closest<HTMLElement>("[data-dm-nav-unified]");
    if (unifiedBtn?.dataset.dmNavUnified === "inbox" || unifiedBtn?.dataset.dmNavUnified === "starred") {
      void mailController.selectNav({ kind: "unified", id: unifiedBtn.dataset.dmNavUnified });
      return;
    }

    const folderBtn = target.closest<HTMLElement>("[data-dm-nav-folder]");
    if (folderBtn?.dataset.dmNavFolder) {
      const folderId = Number.parseInt(folderBtn.dataset.dmNavFolder, 10);
      const accountId = Number.parseInt(folderBtn.dataset.dmNavAccount ?? "0", 10);
      const label = folderBtn.dataset.dmNavLabel ?? "文件夹";
      void mailController.selectNav({ kind: "folder", accountId, folderId, label });
      return;
    }

    const toggleAcc = target.closest<HTMLElement>("[data-dm-toggle-account]");
    if (toggleAcc?.dataset.dmToggleAccount) {
      mailController.toggleAccountCollapsed(Number.parseInt(toggleAcc.dataset.dmToggleAccount, 10));
      return;
    }

    const threadBtn = target.closest<HTMLElement>("[data-dm-open-thread]");
    if (threadBtn?.dataset.dmOpenThread) {
      const tid = Number.parseInt(threadBtn.dataset.dmOpenThread, 10);
      const mid = Number.parseInt(threadBtn.dataset.dmFocusMsg ?? "0", 10) || 0;
      void mailController.openThread(tid, mid);
      return;
    }

    const composeBtn = target.closest<HTMLElement>("[data-dm-compose-mode]");
    if (composeBtn?.dataset.dmComposeMode) {
      const mode = composeBtn.dataset.dmComposeMode as "new" | "reply" | "reply_all" | "forward";
      const srcId = Number.parseInt(composeBtn.dataset.dmSourceMsg ?? "0", 10) || 0;
      void mailController.openCompose(mode, srcId);
      return;
    }

    const toggleMsg = target.closest<HTMLElement>("[data-dm-toggle-msg]");
    if (toggleMsg?.dataset.dmToggleMsg) {
      void mailController.toggleMessageExpanded(Number.parseInt(toggleMsg.dataset.dmToggleMsg, 10));
      return;
    }

    const remoteBtn = target.closest<HTMLElement>("[data-dm-load-remote]");
    if (remoteBtn?.dataset.dmLoadRemote) {
      void mailController.loadRemoteImages(Number.parseInt(remoteBtn.dataset.dmLoadRemote, 10));
      return;
    }

    const attBtn = target.closest<HTMLElement>("[data-dm-save-att]");
    if (attBtn?.dataset.dmSaveAtt) {
      const id = Number.parseInt(attBtn.dataset.dmSaveAtt, 10);
      const name = attBtn.dataset.dmAttName ?? "attachment";
      void mailController.saveAttachment(id, name);
    }
  });

  stageEl.addEventListener("input", (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (!input || input.id !== "dm-search-input") return;
    const val = input.value;
    mailController.state.searchQuery = val;
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer);
    }
    searchTimer = window.setTimeout(() => {
      searchTimer = null;
      void mailController.runSearch(val);
    }, 280);
  });

  stageEl.addEventListener("keydown", (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "dm-search-input" && ev.key === "Enter") {
      if (searchTimer !== null) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
      void mailController.runSearch(input.value);
    }
  });
}

export function bindModalEvents(overlayEl: HTMLElement): void {
  if (boundModals.has(overlayEl)) return;
  boundModals.add(overlayEl);

  overlayEl.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    if (target === overlayEl && overlayEl.dataset.dmModalBackdrop === "1") {
      mailController.closeModal();
      return;
    }

    const btn = target.closest<HTMLElement>("[data-dm-action]");
    if (btn) {
      const action = btn.dataset.dmAction;
      const modal = mailController.state.modal;
      switch (action) {
        case "close-modal":
          mailController.closeModal();
          return;
        case "compose-toggle-cc":
          if (modal.kind === "compose") {
            modal.data.showCcBcc = !modal.data.showCcBcc;
            mailController.emitModal(false);
          }
          return;
        case "compose-add-att":
          void mailController.addComposeAttachment();
          return;
        case "compose-save":
          void mailController.saveComposeDraft(false);
          return;
        case "compose-send":
          void mailController.sendCompose();
          return;
        case "compose-discard":
          void mailController.discardCompose();
          return;
        case "add-account":
          mailController.openAddAccount();
          return;
        case "detect-provider":
          void mailController.detectProvider();
          return;
        case "start-oauth":
          void mailController.startOAuth();
          return;
        case "open-oauth-url":
          if (mailController.oauthAuthUrl) {
            void mailController.openExternal(mailController.oauthAuthUrl);
          }
          return;
        case "copy-oauth-url":
          if (mailController.oauthAuthUrl) {
            void mailController.copyText(mailController.oauthAuthUrl, "授权链接");
          }
          return;
        case "acc-toggle-advanced":
          if (modal.kind === "add-account") {
            modal.data.showAdvanced = !modal.data.showAdvanced;
            mailController.emitModal(false);
          }
          return;
        case "test-account":
          void mailController.submitAddAccount(true);
          return;
        case "save-account":
          void mailController.submitAddAccount(false);
          return;
        case "profile-new":
          mailController.startCreateProfile();
          return;
        case "profile-cancel":
          mailController.cancelProfileForm();
          return;
        case "profile-save":
          void mailController.saveProfileForm();
          return;
      }
    }

    const remAtt = target.closest<HTMLElement>("[data-dm-remove-att]");
    if (remAtt?.dataset.dmRemoveAtt) {
      void mailController.removeComposeAttachment(Number.parseInt(remAtt.dataset.dmRemoveAtt, 10));
      return;
    }

    const pSwitch = target.closest<HTMLElement>("[data-dm-profile-switch]");
    if (pSwitch?.dataset.dmProfileSwitch) {
      const id = pSwitch.dataset.dmProfileSwitch;
      mailController.closeModal();
      void mailController.selectProfile(id);
      return;
    }
    const pEdit = target.closest<HTMLElement>("[data-dm-profile-edit]");
    if (pEdit?.dataset.dmProfileEdit) {
      mailController.startEditProfile(pEdit.dataset.dmProfileEdit);
      return;
    }
    const pRestart = target.closest<HTMLElement>("[data-dm-profile-restart]");
    if (pRestart?.dataset.dmProfileRestart) {
      void mailController.restartProfileEngine(pRestart.dataset.dmProfileRestart);
      return;
    }
    const pDelAsk = target.closest<HTMLElement>("[data-dm-profile-delete-ask]");
    if (pDelAsk?.dataset.dmProfileDeleteAsk && mailController.state.modal.kind === "profiles") {
      mailController.state.modal.data.confirmDeleteId = pDelAsk.dataset.dmProfileDeleteAsk;
      mailController.emitModal(false);
      return;
    }
    const pDelConf = target.closest<HTMLElement>("[data-dm-profile-delete-confirm]");
    if (pDelConf?.dataset.dmProfileDeleteConfirm) {
      void mailController.deleteProfile(pDelConf.dataset.dmProfileDeleteConfirm);
      return;
    }

    const aDelAsk = target.closest<HTMLElement>("[data-dm-acc-remove-ask]");
    if (aDelAsk?.dataset.dmAccRemoveAsk && mailController.state.modal.kind === "accounts") {
      mailController.state.modal.confirmRemoveId = Number.parseInt(aDelAsk.dataset.dmAccRemoveAsk, 10);
      mailController.emitModal(false);
      return;
    }
    const aDelConf = target.closest<HTMLElement>("[data-dm-acc-remove-confirm]");
    if (aDelConf?.dataset.dmAccRemoveConfirm) {
      void mailController.removeAccount(Number.parseInt(aDelConf.dataset.dmAccRemoveConfirm, 10));
    }
  });

  const syncField = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, isChange: boolean): void => {
    const modal = mailController.state.modal;
    const cField = el.dataset.dmComposeField;
    if (cField && modal.kind === "compose") {
      if (cField === "accountId") {
        modal.data.accountId = Number.parseInt(el.value, 10) || modal.data.accountId;
      } else if (cField === "to" || cField === "cc" || cField === "bcc" || cField === "subject" || cField === "bodyText") {
        modal.data[cField] = el.value;
      }
      return;
    }
    const aField = el.dataset.dmAccField;
    if (aField && modal.kind === "add-account") {
      if (aField === "providerId" && isChange) {
        mailController.applyProviderPreset(el.value);
        return;
      }
      if (
        aField === "email" ||
        aField === "name" ||
        aField === "username" ||
        aField === "password" ||
        aField === "imapHost" ||
        aField === "imapPort" ||
        aField === "imapSecurity" ||
        aField === "smtpHost" ||
        aField === "smtpPort" ||
        aField === "smtpSecurity"
      ) {
        modal.data[aField] = el.value;
      }
      return;
    }
    const pField = el.dataset.dmProfField;
    if (pField && modal.kind === "profiles") {
      if (pField === "proxyMode" && isChange) {
        modal.data.proxyMode = el.value as ProxyMode;
        mailController.emitModal(false);
        return;
      }
      if (pField === "name" || pField === "proxyUrl" || pField === "proxyPoolId") {
        modal.data[pField] = el.value;
      }
    }
  };

  overlayEl.addEventListener("input", (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (el) syncField(el, false);
  });

  overlayEl.addEventListener("change", (ev) => {
    const el = ev.target as HTMLSelectElement | HTMLInputElement | null;
    if (el) syncField(el, true);
  });
}

export function patchMountedModal(overlayClass: string): void {
  const existing = document.getElementById("dm-modal-overlay");
  if (!existing) return;
  const html = renderMailModal(mailController.state, overlayClass, mailController.oauthAuthUrl);
  if (!html) {
    existing.remove();
    return;
  }
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  const next = tpl.content.firstElementChild as HTMLElement | null;
  if (!next) return;
  existing.innerHTML = next.innerHTML;
}
