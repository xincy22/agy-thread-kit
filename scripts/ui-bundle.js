"use strict";
(() => {
  // src/core/settings.ts
  var FEATURE_IDS = Object.freeze([
    "turnFork",
    "sidebarTree",
    "breadcrumbBar",
    "turnBookmarks",
    "treeBulkActions",
    "branchHistory"
  ]);
  var DEFAULT_FEATURE_FLAGS = Object.freeze({
    turnFork: true,
    sidebarTree: true,
    breadcrumbBar: true,
    turnBookmarks: true,
    treeBulkActions: true,
    branchHistory: true
  });
  var DEFAULT_SETTINGS = Object.freeze({
    features: DEFAULT_FEATURE_FLAGS,
    navigateAfterFork: true,
    showHoverCutLine: true,
    language: "auto"
  });

  // src/ui/selectors.ts
  var HOST_SELECTORS = {
    conversationView: {
      id: "conversationView",
      primary: '[data-testid="conversation-view"]',
      fallback: '.agy-conversation, [data-testid="chat-panel"], main [data-cascade-id]'
    },
    autoscrollViewport: {
      id: "autoscrollViewport",
      primary: '[data-testid="autoscroll-viewport"], [data-ag-autoscroll="true"]',
      fallback: '.agy-scroll-viewport, [data-testid="conversation-view"] .overflow-y-auto'
    },
    agentResponse: {
      id: "agentResponse",
      primary: '[data-testid="agent-response"]',
      fallback: '[data-testid="assistant-message"], .agy-assistant-turn'
    },
    agentResponseText: {
      id: "agentResponseText",
      primary: '[data-testid="planner-response-text"], [data-markdown-root]',
      fallback: ".prose"
    },
    sidebarList: {
      id: "sidebarList",
      primary: '[data-testid="conversation-list-sidebar"]',
      fallback: 'aside [role="list"]'
    },
    sidebarRow: {
      id: "sidebarRow",
      primary: '[data-testid="conversation-row-sidebar"]',
      fallback: "aside [data-cascade-id], aside [data-conv-id]"
    },
    sidebarRunningSpinner: {
      id: "sidebarRunningSpinner",
      primary: '[data-testid="status-loading-spinner"], [data-agent-state-dot="true"]',
      fallback: ".ag-prism-part-spinner"
    },
    composerStopButton: {
      id: "composerStopButton",
      primary: '[data-testid="agent-input-box"] [data-testid="input-cancel-button"], [data-testid="agent-input-box"] [data-testid="stop-button"], [data-testid="agent-input-box"] [data-testid="cancel-button"], [data-testid="agent-loading"]',
      fallback: '[data-testid="agent-input-box"] button[aria-label*="stop" i], [data-testid="agent-input-box"] button[aria-label*="cancel" i]'
    }
  };
  var SUB_CONTAINER_SELECTOR = 'aside, [data-testid="conversation-list-sidebar"], [data-testid="conversation-row-sidebar"], [data-testid="subagent-tab-conversation"], [data-testid="side-question-panel"], [data-testid="side-question-tab-conversation"], .agy-home';
  function isHtmlElement(node) {
    return Boolean(
      node && typeof node === "object" && node.nodeType === 1 && typeof node.style === "object"
    );
  }
  function findDirectChildByClass(parent, className) {
    for (let i = 0; i < parent.children.length; i++) {
      const child = parent.children[i];
      if (child.classList.contains(className) && isHtmlElement(child)) {
        return child;
      }
    }
    return null;
  }
  function queryOne(root, contract) {
    if (!root || typeof root.querySelector !== "function") return null;
    return root.querySelector(contract.primary) ?? root.querySelector(contract.fallback);
  }
  function queryAll(root, contract) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    const primaryList = Array.from(root.querySelectorAll(contract.primary));
    if (primaryList.length > 0) return primaryList;
    return Array.from(root.querySelectorAll(contract.fallback));
  }
  function findPrimaryConversationView(doc) {
    const candidates = queryAll(doc, HOST_SELECTORS.conversationView);
    for (const el of candidates) {
      if (!isHtmlElement(el)) continue;
      if (el.hidden || el.style?.display === "none") continue;
      if (el.closest(SUB_CONTAINER_SELECTOR)) continue;
      if (el.querySelector(".agy-home")) continue;
      return el;
    }
    return null;
  }
  function isAgentResponseStreaming(responseEl, isLastResponse, convView, doc) {
    if (responseEl.getAttribute("data-streaming") === "true") return true;
    if (!isLastResponse) return false;
    if (queryOne(convView, HOST_SELECTORS.composerStopButton)) return true;
    if (convView.querySelector('[data-testid="agent-input-box"]')) return false;
    return Boolean(queryOne(doc, HOST_SELECTORS.composerStopButton));
  }

  // src/ui/host-bridge.ts
  var OWNED_ATTRS = [
    ["data-agy-thread-kit", "1"],
    ["translate", "no"],
    ["data-no-translate", "true"],
    ["data-ag-localization-skip", "true"],
    ["data-agy-no-translate", "true"],
    ["data-antigravity-zh-skip", "1"],
    ["data-ag-no-i18n", "1"],
    ["data-ag-owned", "1"]
  ];
  function markOwned(el) {
    for (const [k, v] of OWNED_ATTRS) {
      el.setAttribute(k, v);
    }
    return el;
  }
  function isOwnedElement(node) {
    if (!node) return false;
    const el = typeof node.closest === "function" ? node : node.parentElement;
    return Boolean(el?.closest('[data-agy-thread-kit="1"]'));
  }
  function parseTsMs(raw) {
    if (raw === null || raw === void 0 || raw === "") return 0;
    if (typeof raw === "bigint" || typeof raw === "number") {
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) return 0;
      return num < 1e11 ? Math.floor(num * 1e3) : Math.floor(num);
    }
    if (typeof raw === "string" && raw.trim()) {
      const s = raw.trim();
      if (/^\d+(?:\.\d+)?$/.test(s)) return parseTsMs(Number(s));
      const parsed = Date.parse(s);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    if (typeof raw === "object") {
      const obj = raw;
      const sec = Number(obj.seconds ?? obj.sec);
      if (Number.isFinite(sec) && sec > 0) {
        const nanos = Number(obj.nanos ?? 0);
        return Math.floor(sec * 1e3 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
      }
    }
    return 0;
  }
  function isSummaryVisible(s) {
    if (!s || typeof s !== "object") return false;
    if (s.killed || s.archived || s.annotations?.archived || s.annotations?.hidden) return false;
    const meta = s.trajectoryMetadata;
    if (meta?.parentConversationId || meta?.isBattleModeFork || meta?.sourceMetadata?.hideFromConversationList) {
      return false;
    }
    const tt = s.trajectoryType;
    return tt !== "SIDE_QUESTION" && tt !== "COMMIT_MESSAGE_GENERATION" && tt !== 2 && tt !== 3;
  }
  function isSummaryRunning(s) {
    const st = s.status;
    return st === 2 || st === 4 || st === "RUNNING" || st === "CASCADE_RUN_STATUS_RUNNING" || Boolean(s.notFullyIdle || s.hasRunningSubagents || s.hasActiveChildren);
  }
  function findFiberRoot(doc) {
    const rootEl = doc.getElementById("root") || doc.body?.firstElementChild;
    if (!rootEl) return null;
    const key = Object.keys(rootEl).find(
      (k) => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$")
    );
    if (!key) return null;
    const raw = rootEl[key];
    return raw?.current || raw?.stateNode?.current || raw || null;
  }
  function getRowConversationId(rowEl) {
    if (!rowEl) return "";
    const direct = rowEl.getAttribute("data-cascade-id") || rowEl.getAttribute("data-conv-id") || rowEl.getAttribute("data-conversation-id") || "";
    if (direct.trim()) return direct.trim();
    const href = rowEl.getAttribute("href") || rowEl.querySelector("a[href]")?.getAttribute("href") || "";
    const match = /\/c\/([^/?#]+)/.exec(href);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
    return "";
  }
  function extractRowTitle(rowEl, fallback) {
    const explicit = rowEl.getAttribute("data-title") || rowEl.querySelector("[data-atk-row-title]")?.textContent;
    if (explicit?.trim()) return explicit.trim();
    for (const el of rowEl.querySelectorAll(".truncate, span")) {
      if (isOwnedElement(el)) continue;
      const text = el.textContent?.trim() || "";
      if (text) return text;
    }
    return fallback;
  }
  function createHostBridge(doc, win) {
    let store = null;
    let router = null;
    let customNavigate = null;
    let externalProvider = null;
    const listeners = /* @__PURE__ */ new Set();
    let storeUnsub = null;
    let routerUnsub = null;
    function notifyListeners() {
      for (const cb of listeners) {
        try {
          cb();
        } catch {
        }
      }
    }
    function bindHostSubscriptions() {
      if (listeners.size === 0) return;
      if (store && !storeUnsub && typeof store.subscribe === "function") {
        try {
          const unsub = store.subscribe(() => notifyListeners());
          storeUnsub = typeof unsub === "function" ? unsub : () => {
          };
        } catch {
          storeUnsub = null;
        }
      }
      if (router && !routerUnsub && typeof router.subscribe === "function") {
        try {
          const unsub = router.subscribe("onResolved", () => notifyListeners());
          routerUnsub = typeof unsub === "function" ? unsub : () => {
          };
        } catch {
          routerUnsub = null;
        }
      }
    }
    function disposeHostSubscriptions() {
      if (storeUnsub) {
        try {
          storeUnsub();
        } catch {
        }
        storeUnsub = null;
      }
      if (routerUnsub) {
        try {
          routerUnsub();
        } catch {
        }
        routerUnsub = null;
      }
    }
    function probe() {
      if (store && router) {
        bindHostSubscriptions();
        return;
      }
      const start = findFiberRoot(doc);
      if (!start) return;
      const seen = /* @__PURE__ */ new Set();
      const queue = [start];
      for (let i = 0; i < queue.length && i < 9e3; i++) {
        const fiber = queue[i];
        if (!fiber || typeof fiber !== "object" || seen.has(fiber)) continue;
        seen.add(fiber);
        const mp = fiber.memoizedProps;
        const val = mp?.value;
        if (!store && val?.store && typeof val.store.getState === "function") {
          store = val.store;
        }
        if (!router && val && typeof val.navigate === "function" && typeof val.state === "object" && val.state !== null && "location" in val.state) {
          router = val;
        }
        if (!router && mp?.router && typeof mp.router.navigate === "function") {
          router = mp.router;
        }
        if (store && router) break;
        if (fiber.child && typeof fiber.child === "object") queue.push(fiber.child);
        if (fiber.sibling && typeof fiber.sibling === "object") queue.push(fiber.sibling);
      }
      bindHostSubscriptions();
    }
    function subscribe(onChange) {
      listeners.add(onChange);
      probe();
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) {
          disposeHostSubscriptions();
        }
      };
    }
    function getActiveConversationId() {
      const pathname = router?.state?.location?.pathname || win.location?.pathname || "";
      const match = /\/c\/([^/?#]+)/.exec(pathname);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]);
        } catch {
          return match[1];
        }
      }
      const selected = doc.querySelector(
        `${HOST_SELECTORS.sidebarRow.primary}[data-selected="true"]:not([data-agy-thread-kit="1"])`
      );
      const fromRow = getRowConversationId(selected);
      if (fromRow) return fromRow;
      const convView = doc.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      return convView?.getAttribute("data-cascade-id")?.trim() || "";
    }
    function readConversations(untitledLabel) {
      if (externalProvider) {
        return externalProvider();
      }
      probe();
      const byId = /* @__PURE__ */ new Map();
      const st = store?.getState?.();
      const summaries = st?.trajectorySummaries?.summaries || st?.conversation?.summaries;
      if (summaries && typeof summaries === "object") {
        for (const [id, s] of Object.entries(summaries)) {
          if (!id || !isSummaryVisible(s)) continue;
          byId.set(id, {
            id,
            title: (s.annotations?.title || s.summary || s.title || "").trim() || untitledLabel,
            projectId: s.projectId || s.workspaceId || void 0,
            updatedAt: parseTsMs(s.lastModifiedTime) || parseTsMs(s.updatedAt) || parseTsMs(s.createdTime),
            pinned: Boolean(s.annotations?.pinned),
            running: isSummaryRunning(s),
            forkParentConversationId: s.forkParentConversationId || void 0
          });
        }
      }
      const domList = [];
      const seenDom = /* @__PURE__ */ new Set();
      for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
        if (isOwnedElement(row)) continue;
        const id = getRowConversationId(row);
        if (!id || seenDom.has(id)) continue;
        seenDom.add(id);
        const fromStore = byId.get(id);
        const domRunning = Boolean(
          row.querySelector(HOST_SELECTORS.sidebarRunningSpinner.primary) || row.getAttribute("data-running") === "true"
        );
        const domTitle = extractRowTitle(row, untitledLabel);
        domList.push(
          fromStore ? {
            ...fromStore,
            running: fromStore.running || domRunning
          } : {
            id,
            title: domTitle,
            updatedAt: Date.now() - domList.length * 1e3,
            pinned: row.getAttribute("data-pinned") === "true",
            running: domRunning,
            forkParentConversationId: row.getAttribute("data-fork-parent-id") || void 0
          }
        );
      }
      for (const [id, item] of byId.entries()) {
        if (!seenDom.has(id)) domList.push(item);
      }
      return domList;
    }
    function navigateViaDomFallback(conversationId, href) {
      for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
        if (isOwnedElement(row)) continue;
        if (getRowConversationId(row) === conversationId && isHtmlElement(row)) {
          const innerLink = row.querySelector("a[href]");
          if (isHtmlElement(innerLink)) {
            innerLink.click();
            return true;
          }
          row.click();
          return true;
        }
      }
      const link = doc.querySelector(`a[href="${href}"]`);
      if (isHtmlElement(link)) {
        link.click();
        return true;
      }
      if (win.history?.pushState) {
        win.history.pushState({}, "", href);
        const PopEvt = win.PopStateEvent ?? globalThis.PopStateEvent;
        if (typeof PopEvt === "function") {
          win.dispatchEvent(new PopEvt("popstate"));
        }
      }
      return false;
    }
    function navigateToConversation(conversationId) {
      if (!conversationId) return false;
      if (customNavigate) {
        customNavigate(conversationId);
        return true;
      }
      probe();
      const href = `/c/${encodeURIComponent(conversationId)}`;
      if (router && typeof router.navigate === "function") {
        const tryHrefThenDom = () => {
          try {
            const second = router?.navigate?.({ to: href });
            if (second && typeof second.catch === "function") {
              ;
              second.catch(() => navigateViaDomFallback(conversationId, href));
            }
          } catch {
            navigateViaDomFallback(conversationId, href);
          }
        };
        try {
          const first = router.navigate({ to: "/c/$cascadeId", params: { cascadeId: conversationId } });
          if (first && typeof first.catch === "function") {
            ;
            first.catch(() => tryHrefThenDom());
          }
          return true;
        } catch {
          tryHrefThenDom();
          return true;
        }
      }
      return navigateViaDomFallback(conversationId, href);
    }
    return {
      probe,
      subscribe,
      getActiveConversationId,
      readConversations,
      navigateToConversation,
      setNavigateHandler: (handler) => {
        customNavigate = handler;
      },
      setExternalConversationsProvider: (provider) => {
        externalProvider = provider;
      }
    };
  }

  // src/ui/components/toast.ts
  var PORTAL_ID = "atk-overlay-portal";
  function ensurePortal(doc) {
    const body = doc.body;
    if (!body) return null;
    let portal = doc.getElementById(PORTAL_ID);
    if (!portal) {
      portal = markOwned(doc.createElement("div"));
      portal.id = PORTAL_ID;
      portal.className = "atk-portal";
      body.appendChild(portal);
    }
    return portal;
  }
  function createToastController(doc, durationMs = 2600) {
    let currentEl = null;
    let timer = null;
    function clear() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      currentEl?.remove();
      currentEl = null;
    }
    function show(message, tone = "info") {
      const portal = ensurePortal(doc);
      if (!portal || !message) return;
      clear();
      const el = markOwned(doc.createElement("div"));
      el.className = "atk-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      el.setAttribute("data-tone", tone);
      el.textContent = message;
      portal.appendChild(el);
      currentEl = el;
      timer = setTimeout(() => {
        clear();
      }, durationMs);
    }
    return {
      show,
      destroy: clear
    };
  }

  // src/ui/components/popover.ts
  function isAnchorElement(anchor) {
    return Boolean(anchor && typeof anchor.getBoundingClientRect === "function");
  }
  function resolveAnchorRect(anchor, fallbackRect) {
    if (!isAnchorElement(anchor)) {
      return {
        left: anchor.x,
        top: anchor.y,
        bottom: anchor.y,
        width: 1,
        height: 1
      };
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && fallbackRect) {
      return fallbackRect;
    }
    return {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
  }
  function positionPanel(panel, anchor, win, fallbackRect) {
    const rect = resolveAnchorRect(anchor, fallbackRect);
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    const pw = panel.offsetWidth || 260;
    const ph = panel.offsetHeight || 120;
    let left = Math.min(Math.max(8, rect.left), Math.max(8, vw - pw - 10));
    let top = rect.bottom + (isAnchorElement(anchor) ? 6 : 2);
    if (top + ph > vh - 10) {
      top = Math.max(8, rect.top - ph - 6);
    }
    if (rect.width === 0 && rect.height === 0) {
      left = Math.max(16, Math.round((vw - pw) / 2));
      top = Math.max(16, Math.round(vh * 0.25));
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    return rect;
  }
  function createPopoverManager(doc, win) {
    let activeEl = null;
    let cleanupFns = [];
    let lastAnchorRect = null;
    function close() {
      for (const fn of cleanupFns) fn();
      cleanupFns = [];
      activeEl?.remove();
      activeEl = null;
    }
    function mountPanel(anchor, panel, onDismiss) {
      close();
      const portal = ensurePortal(doc);
      if (!portal) {
        onDismiss?.();
        return;
      }
      for (const evtType of ["pointerdown", "mousedown", "click", "contextmenu"]) {
        panel.addEventListener(evtType, (e) => {
          e.stopPropagation();
          if (evtType === "contextmenu") e.preventDefault();
        });
      }
      portal.appendChild(panel);
      activeEl = panel;
      lastAnchorRect = positionPanel(panel, anchor, win, lastAnchorRect);
      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
          onDismiss?.();
        }
      };
      const onPointerDown = (e) => {
        const target = e.target;
        if (target && panel.contains(target)) return;
        if (target && isAnchorElement(anchor) && anchor.isConnected && anchor.contains(target)) return;
        close();
        onDismiss?.();
      };
      doc.addEventListener("keydown", onKey, true);
      const tid = setTimeout(() => {
        doc.addEventListener("pointerdown", onPointerDown, true);
      }, 0);
      cleanupFns.push(() => {
        clearTimeout(tid);
        doc.removeEventListener("keydown", onKey, true);
        doc.removeEventListener("pointerdown", onPointerDown, true);
      });
    }
    function openPrompt(opts) {
      return new Promise((resolve) => {
        let settled = false;
        const settle = (val) => {
          if (settled) return;
          settled = true;
          close();
          resolve(val);
        };
        const panel = markOwned(doc.createElement("div"));
        panel.className = "atk-popover atk-popover-form";
        panel.setAttribute("role", "dialog");
        const titleEl = doc.createElement("div");
        titleEl.className = "atk-popover-title";
        titleEl.textContent = opts.title;
        const input = doc.createElement("input");
        input.type = "text";
        input.className = "atk-input";
        input.placeholder = opts.placeholder;
        input.value = opts.initialValue ?? "";
        const actions = doc.createElement("div");
        actions.className = "atk-popover-actions";
        const cancelBtn = doc.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "atk-btn atk-btn-ghost";
        cancelBtn.textContent = opts.cancelLabel;
        cancelBtn.addEventListener("click", () => settle(null));
        const confirmBtn = doc.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "atk-btn atk-btn-primary";
        confirmBtn.textContent = opts.confirmLabel;
        const submit = () => {
          const val = input.value.trim();
          settle(val || null);
        };
        confirmBtn.addEventListener("click", submit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        });
        actions.append(cancelBtn, confirmBtn);
        panel.append(titleEl, input, actions);
        mountPanel(opts.anchorEl, panel, () => settle(null));
        input.focus();
        input.select();
      });
    }
    function openConfirm(opts) {
      return new Promise((resolve) => {
        let settled = false;
        const settle = (ok) => {
          if (settled) return;
          settled = true;
          close();
          resolve(ok);
        };
        const panel = markOwned(doc.createElement("div"));
        panel.className = "atk-popover atk-popover-form";
        panel.setAttribute("role", "alertdialog");
        const titleEl = doc.createElement("div");
        titleEl.className = "atk-popover-title";
        titleEl.textContent = opts.title;
        const msgEl = doc.createElement("div");
        msgEl.className = "atk-popover-desc";
        msgEl.textContent = opts.message;
        const actions = doc.createElement("div");
        actions.className = "atk-popover-actions";
        const cancelBtn = doc.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "atk-btn atk-btn-ghost";
        cancelBtn.textContent = opts.cancelLabel;
        cancelBtn.addEventListener("click", () => settle(false));
        const confirmBtn = doc.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = opts.danger ? "atk-btn atk-btn-danger" : "atk-btn atk-btn-primary";
        confirmBtn.textContent = opts.confirmLabel;
        confirmBtn.addEventListener("click", () => settle(true));
        actions.append(cancelBtn, confirmBtn);
        panel.append(titleEl, msgEl, actions);
        mountPanel(opts.anchorEl, panel, () => settle(false));
        confirmBtn.focus();
      });
    }
    function openMenu(anchorEl, items) {
      const panel = markOwned(doc.createElement("div"));
      panel.className = "atk-popover atk-menu";
      panel.setAttribute("role", "menu");
      for (const item of items) {
        if (item.separatorBefore) {
          const sep = doc.createElement("div");
          sep.className = "atk-menu-sep";
          sep.setAttribute("role", "separator");
          panel.appendChild(sep);
        }
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.role = "menuitem";
        btn.setAttribute("data-atk-menu-id", item.id);
        btn.className = item.danger ? "atk-menu-item is-danger" : "atk-menu-item";
        btn.textContent = item.label;
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          close();
          item.onSelect();
        });
        panel.appendChild(btn);
      }
      mountPanel(anchorEl, panel);
    }
    function openCustom(anchorEl, buildBody) {
      const panel = markOwned(doc.createElement("div"));
      panel.className = "atk-popover";
      panel.setAttribute("role", "dialog");
      panel.appendChild(buildBody(close));
      mountPanel(anchorEl, panel);
    }
    return {
      openPrompt,
      openConfirm,
      openMenu,
      openCustom,
      close,
      destroy: close
    };
  }

  // src/ui/components/tooltip.ts
  var TIP_SELECTOR = "[data-atk-tip]";
  var OPEN_DELAY_MS = 150;
  var WARM_DELAY_MS = 40;
  var WARM_WINDOW_MS = 260;
  function findTipAnchor(target) {
    if (!target || typeof target !== "object") return null;
    const el = target;
    if (typeof el.closest !== "function") return null;
    const anchor = el.closest(TIP_SELECTOR);
    if (!isHtmlElement(anchor)) return null;
    const tip = anchor.getAttribute("data-atk-tip");
    return tip && tip.trim().length > 0 ? anchor : null;
  }
  function positionTooltip(panel, anchorEl, arrowEl, win) {
    const rect = anchorEl.getBoundingClientRect();
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    const pw = panel.offsetWidth || 180;
    const ph = panel.offsetHeight || 40;
    const gap = 8;
    if (rect.width === 0 && rect.height === 0) {
      panel.setAttribute("data-side", "top");
      panel.style.left = "16px";
      panel.style.top = "16px";
      arrowEl.style.left = "24px";
      return;
    }
    let side = anchorEl.getAttribute("data-atk-tip-pos") === "bottom" ? "bottom" : "top";
    if (side === "top" && rect.top - ph - gap < 8 && rect.bottom + ph + gap <= vh - 8) {
      side = "bottom";
    } else if (side === "bottom" && rect.bottom + ph + gap > vh - 8 && rect.top - ph - gap >= 8) {
      side = "top";
    }
    const rawTop = side === "top" ? rect.top - ph - gap : rect.bottom + gap;
    const top = Math.min(Math.max(8, rawTop), Math.max(8, vh - ph - 8));
    const centerX = rect.left + rect.width / 2;
    const align = anchorEl.getAttribute("data-atk-tip-align");
    const rawLeft = align === "end" ? rect.right - pw : centerX - pw / 2;
    const left = Math.min(Math.max(8, rawLeft), Math.max(8, vw - pw - 8));
    const arrowX = Math.min(Math.max(12, centerX - left), Math.max(12, pw - 12));
    panel.setAttribute("data-side", side);
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    arrowEl.style.left = `${Math.round(arrowX)}px`;
  }
  function createTooltipController(doc, win) {
    let activeEl = null;
    let activeAnchor = null;
    let pendingAnchor2 = null;
    let showTimer = null;
    let lastClosedAt = 0;
    let recentPointerDown = false;
    let pointerResetTimer = null;
    function clearTimer() {
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
      pendingAnchor2 = null;
    }
    function hide() {
      clearTimer();
      if (activeEl) {
        activeEl.remove();
        activeEl = null;
        lastClosedAt = Date.now();
      }
      activeAnchor = null;
    }
    function renderFor(anchorEl) {
      if (!anchorEl.isConnected) {
        hide();
        return;
      }
      const text = anchorEl.getAttribute("data-atk-tip")?.trim();
      if (!text) {
        hide();
        return;
      }
      const portal = ensurePortal(doc);
      if (!portal) return;
      clearTimer();
      activeEl?.remove();
      activeEl = null;
      const panel = markOwned(doc.createElement("div"));
      panel.className = "atk-tooltip";
      panel.setAttribute("role", "tooltip");
      const main = doc.createElement("div");
      main.className = "atk-tooltip-main";
      main.textContent = text;
      panel.appendChild(main);
      const kbdText = anchorEl.getAttribute("data-atk-tip-kbd")?.trim();
      const subText = anchorEl.getAttribute("data-atk-tip-sub")?.trim();
      if (kbdText || subText) {
        const hint = doc.createElement("div");
        hint.className = "atk-tooltip-hint";
        if (kbdText) {
          const kbd = doc.createElement("kbd");
          kbd.className = "atk-kbd";
          kbd.textContent = kbdText;
          hint.appendChild(kbd);
        }
        if (subText) {
          const sub = doc.createElement("span");
          sub.textContent = subText;
          hint.appendChild(sub);
        }
        panel.appendChild(hint);
      }
      const arrow = doc.createElement("span");
      arrow.className = "atk-tooltip-arrow";
      arrow.setAttribute("aria-hidden", "true");
      panel.appendChild(arrow);
      portal.appendChild(panel);
      positionTooltip(panel, anchorEl, arrow, win);
      activeEl = panel;
      activeAnchor = anchorEl;
    }
    function scheduleShow(anchorEl, immediate = false) {
      if (activeAnchor === anchorEl && activeEl?.isConnected) {
        renderFor(anchorEl);
        return;
      }
      clearTimer();
      const warm = Date.now() - lastClosedAt < WARM_WINDOW_MS;
      const delay = immediate ? 0 : warm ? WARM_DELAY_MS : OPEN_DELAY_MS;
      if (delay === 0) {
        renderFor(anchorEl);
        return;
      }
      pendingAnchor2 = anchorEl;
      showTimer = setTimeout(() => {
        showTimer = null;
        const target = pendingAnchor2;
        pendingAnchor2 = null;
        if (target) renderFor(target);
      }, delay);
    }
    const onMouseOver = (evt) => {
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      if (anchor === activeAnchor || anchor === pendingAnchor2) return;
      scheduleShow(anchor, false);
    };
    const onMouseOut = (evt) => {
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      const related = evt.relatedTarget;
      if (related && anchor.contains(related)) return;
      if (pendingAnchor2 === anchor) {
        clearTimer();
      }
      if (activeAnchor === anchor) {
        hide();
      }
    };
    const onFocusIn = (evt) => {
      if (recentPointerDown) return;
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      scheduleShow(anchor, true);
    };
    const onFocusOut = (evt) => {
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      const related = evt.relatedTarget;
      if (related && anchor.contains(related)) return;
      if (pendingAnchor2 === anchor) clearTimer();
      if (activeAnchor === anchor) hide();
    };
    const onPointerDown = () => {
      recentPointerDown = true;
      if (pointerResetTimer !== null) clearTimeout(pointerResetTimer);
      pointerResetTimer = setTimeout(() => {
        pointerResetTimer = null;
        recentPointerDown = false;
      }, 300);
      hide();
    };
    const onKeyDown = (evt) => {
      const ke = evt;
      if (ke.key === "Tab") {
        recentPointerDown = false;
      } else if (ke.key === "Escape") {
        hide();
      }
    };
    const onScrollOrResize = () => {
      hide();
    };
    doc.addEventListener("mouseover", onMouseOver, true);
    doc.addEventListener("mouseout", onMouseOut, true);
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("scroll", onScrollOrResize, true);
    win.addEventListener("blur", onScrollOrResize);
    win.addEventListener("resize", onScrollOrResize);
    function prune() {
      if (activeAnchor && !activeAnchor.isConnected) {
        hide();
      } else if (pendingAnchor2 && !pendingAnchor2.isConnected) {
        clearTimer();
      }
    }
    function destroy() {
      if (pointerResetTimer !== null) {
        clearTimeout(pointerResetTimer);
        pointerResetTimer = null;
      }
      hide();
      doc.removeEventListener("mouseover", onMouseOver, true);
      doc.removeEventListener("mouseout", onMouseOut, true);
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("focusout", onFocusOut, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("scroll", onScrollOrResize, true);
      win.removeEventListener("blur", onScrollOrResize);
      win.removeEventListener("resize", onScrollOrResize);
    }
    return { hide, prune, destroy };
  }

  // src/ui/components/markdown.ts
  function appendInlineMarkdown(doc, parent, text, opts) {
    const tokenRe = /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
      }
      if (match[1]) {
        const code = doc.createElement("code");
        code.className = "atk-md-inline-code";
        code.textContent = match[1].slice(1, -1);
        parent.appendChild(code);
      } else if (match[2]) {
        const label = match[3] || "";
        const href = match[4] || "";
        appendMarkdownLink(doc, parent, label, href, opts);
      } else if (match[5] || match[7]) {
        const strong = doc.createElement("strong");
        appendInlineMarkdown(doc, strong, match[6] ?? match[8] ?? "", opts);
        parent.appendChild(strong);
      } else if (match[9]) {
        const del = doc.createElement("del");
        appendInlineMarkdown(doc, del, match[10] ?? "", opts);
        parent.appendChild(del);
      } else if (match[11]) {
        const em = doc.createElement("em");
        appendInlineMarkdown(doc, em, match[12] ?? "", opts);
        parent.appendChild(em);
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < text.length) {
      parent.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
  }
  function appendMarkdownLink(doc, parent, label, href, opts) {
    const lower = href.toLowerCase();
    if (lower.startsWith("conversation://")) {
      const cid = href.slice("conversation://".length).trim();
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "atk-md-conv-link";
      btn.textContent = label;
      btn.title = cid;
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        if (cid) opts.onNavigateConversation?.(cid);
      });
      parent.appendChild(btn);
      return;
    }
    if (lower.startsWith("file://")) {
      const pill = doc.createElement("button");
      pill.type = "button";
      pill.className = "atk-md-file-pill";
      pill.textContent = label;
      const displayPath = href.replace(/^file:\/\/\/?/i, "");
      pill.title = displayPath;
      pill.addEventListener("click", (evt) => {
        evt.stopPropagation();
        opts.onCopyText?.(displayPath, "path");
      });
      parent.appendChild(pill);
      return;
    }
    if (lower.startsWith("https://") || lower.startsWith("http://")) {
      const a = doc.createElement("a");
      a.className = "atk-md-link";
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = label;
      parent.appendChild(a);
      return;
    }
    parent.appendChild(doc.createTextNode(label));
  }
  function isTableSeparatorLine(line) {
    const trimmed = line.trim();
    if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
    const cells = splitTableRow(trimmed);
    return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
  }
  function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((c) => c.trim());
  }
  function isBlockStarter(line, nextLine) {
    const t = line.trim();
    if (!t) return true;
    if (/^```/.test(t)) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^([-*_])\1{2,}\s*$/.test(t)) return true;
    if (/^>\s?/.test(t)) return true;
    if (/^[-*+]\s+/.test(t)) return true;
    if (/^\d+[.)]\s+/.test(t)) return true;
    if (t.includes("|") && nextLine !== void 0 && isTableSeparatorLine(nextLine)) return true;
    return false;
  }
  function renderMarkdownToFragment(doc, markdown, opts = {}) {
    const frag = doc.createDocumentFragment();
    if (!markdown || !markdown.trim()) return frag;
    const lines = markdown.replace(/\r\n/g, "\n").split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i += 1;
        continue;
      }
      const fenceMatch = /^```([^\s`]*)/.exec(trimmed);
      if (fenceMatch) {
        const lang = fenceMatch[1] || "";
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const wrap = doc.createElement("div");
        wrap.className = "atk-md-code-block";
        const header = doc.createElement("div");
        header.className = "atk-md-code-header";
        const langEl = doc.createElement("span");
        langEl.className = "atk-md-code-lang";
        langEl.textContent = lang || "text";
        header.appendChild(langEl);
        const codeText = codeLines.join("\n");
        if (opts.onCopyText) {
          const copyBtn = doc.createElement("button");
          copyBtn.type = "button";
          copyBtn.className = "atk-md-code-copy";
          copyBtn.textContent = opts.copyLabel || "Copy";
          copyBtn.addEventListener("click", (evt) => {
            evt.stopPropagation();
            opts.onCopyText?.(codeText, "code");
            const orig = copyBtn.textContent;
            copyBtn.textContent = opts.copiedLabel || "Copied";
            setTimeout(() => {
              if (copyBtn.isConnected) copyBtn.textContent = orig;
            }, 1400);
          });
          header.appendChild(copyBtn);
        }
        const pre = doc.createElement("pre");
        pre.className = "atk-md-pre";
        const code = doc.createElement("code");
        code.textContent = codeText;
        pre.appendChild(code);
        wrap.append(header, pre);
        frag.appendChild(wrap);
        continue;
      }
      if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
        const hr = doc.createElement("hr");
        hr.className = "atk-md-hr";
        frag.appendChild(hr);
        i += 1;
        continue;
      }
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        const level = Math.min(4, headingMatch[1].length);
        const h = doc.createElement(`h${level}`);
        h.className = `atk-md-h atk-md-h${level}`;
        appendInlineMarkdown(doc, h, headingMatch[2].trim(), opts);
        frag.appendChild(h);
        i += 1;
        continue;
      }
      if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
        const headerCells = splitTableRow(trimmed);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          bodyRows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const tableWrap = doc.createElement("div");
        tableWrap.className = "atk-md-table-wrap";
        const table = doc.createElement("table");
        table.className = "atk-md-table";
        const thead = doc.createElement("thead");
        const headTr = doc.createElement("tr");
        for (const cell of headerCells) {
          const th = doc.createElement("th");
          appendInlineMarkdown(doc, th, cell, opts);
          headTr.appendChild(th);
        }
        thead.appendChild(headTr);
        table.appendChild(thead);
        if (bodyRows.length > 0) {
          const tbody = doc.createElement("tbody");
          for (const row of bodyRows) {
            const tr = doc.createElement("tr");
            for (let c = 0; c < headerCells.length; c++) {
              const td = doc.createElement("td");
              appendInlineMarkdown(doc, td, row[c] ?? "", opts);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
          table.appendChild(tbody);
        }
        tableWrap.appendChild(table);
        frag.appendChild(tableWrap);
        continue;
      }
      if (/^>\s?/.test(trimmed)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        const bq = doc.createElement("blockquote");
        bq.className = "atk-md-quote";
        bq.appendChild(renderMarkdownToFragment(doc, quoteLines.join("\n"), opts));
        frag.appendChild(bq);
        continue;
      }
      if (/^[-*+]\s+/.test(trimmed)) {
        const ul = doc.createElement("ul");
        ul.className = "atk-md-list";
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          const li = doc.createElement("li");
          appendInlineMarkdown(doc, li, lines[i].trim().replace(/^[-*+]\s+/, ""), opts);
          ul.appendChild(li);
          i += 1;
        }
        frag.appendChild(ul);
        continue;
      }
      if (/^\d+[.)]\s+/.test(trimmed)) {
        const ol = doc.createElement("ol");
        ol.className = "atk-md-list";
        while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
          const li = doc.createElement("li");
          appendInlineMarkdown(doc, li, lines[i].trim().replace(/^\d+[.)]\s+/, ""), opts);
          ol.appendChild(li);
          i += 1;
        }
        frag.appendChild(ol);
        continue;
      }
      const paraLines = [line.trim()];
      i += 1;
      while (i < lines.length && !isBlockStarter(lines[i], lines[i + 1])) {
        paraLines.push(lines[i].trim());
        i += 1;
      }
      const p = doc.createElement("p");
      p.className = "atk-md-p";
      for (let k = 0; k < paraLines.length; k++) {
        if (k > 0) p.appendChild(doc.createElement("br"));
        appendInlineMarkdown(doc, p, paraLines[k], opts);
      }
      frag.appendChild(p);
    }
    return frag;
  }

  // src/ui/icons.ts
  var SVG_NS = "http://www.w3.org/2000/svg";
  var ICON_PATHS = {
    fork: [
      { tag: "circle", attrs: { cx: "12", cy: "18", r: "3" } },
      { tag: "circle", attrs: { cx: "6", cy: "6", r: "3" } },
      { tag: "circle", attrs: { cx: "18", cy: "6", r: "3" } },
      { tag: "path", attrs: { d: "M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" } },
      { tag: "path", attrs: { d: "M12 12v3" } }
    ],
    splitElbow: [
      { tag: "circle", attrs: { cx: "6", cy: "5.5", r: "2", fill: "currentColor", stroke: "none" } },
      { tag: "path", attrs: { d: "M6 7.5v5.5a5 5 0 0 0 5 5h8" } }
    ],
    chevronRight: [{ tag: "polyline", attrs: { points: "9 6 15 12 9 18" } }],
    bookmark: [
      { tag: "path", attrs: { d: "M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" } }
    ],
    bookmarkFilled: [
      {
        tag: "path",
        attrs: {
          d: "M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z",
          fill: "currentColor"
        }
      }
    ],
    edit: [
      { tag: "path", attrs: { d: "M12 20h9" } },
      { tag: "path", attrs: { d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" } }
    ],
    unlink: [
      { tag: "path", attrs: { d: "m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71" } },
      { tag: "path", attrs: { d: "m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71" } },
      { tag: "line", attrs: { x1: "8", y1: "2", x2: "8", y2: "5" } },
      { tag: "line", attrs: { x1: "2", y1: "8", x2: "5", y2: "8" } },
      { tag: "line", attrs: { x1: "16", y1: "19", x2: "16", y2: "22" } },
      { tag: "line", attrs: { x1: "19", y1: "16", x2: "22", y2: "16" } }
    ],
    archive: [
      { tag: "rect", attrs: { width: "20", height: "5", x: "2", y: "3", rx: "1" } },
      { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" } },
      { tag: "path", attrs: { d: "M10 12h4" } }
    ],
    expandAll: [
      { tag: "path", attrs: { d: "m7 15 5 5 5-5" } },
      { tag: "path", attrs: { d: "m7 9 5-5 5 5" } }
    ],
    collapseAll: [
      { tag: "path", attrs: { d: "m7 20 5-5 5 5" } },
      { tag: "path", attrs: { d: "m7 4 5 5 5-5" } }
    ],
    arrowUpLeft: [
      { tag: "path", attrs: { d: "M9 14 4 9l5-5" } },
      { tag: "path", attrs: { d: "M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" } }
    ],
    externalLink: [
      { tag: "path", attrs: { d: "M15 3h6v6" } },
      { tag: "path", attrs: { d: "M10 14 21 3" } },
      { tag: "path", attrs: { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" } }
    ],
    more: [
      { tag: "circle", attrs: { cx: "6", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" } },
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" } },
      { tag: "circle", attrs: { cx: "18", cy: "12", r: "1.3", fill: "currentColor", stroke: "none" } }
    ]
  };
  function createIcon(doc, name, size = 14) {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("atk-icon");
    for (const spec of ICON_PATHS[name]) {
      const node = doc.createElementNS(SVG_NS, spec.tag);
      for (const [k, v] of Object.entries(spec.attrs)) {
        node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  // src/ui/features/branch-history.ts
  var HISTORY_ROOT_CLASS = "atk-branch-history";
  var FALLBACK_SCROLLER_CLASS = "atk-branch-history-scroller";
  var RETRY_COOLDOWN_MS = 5e3;
  var INITIAL_VISIBLE_TURNS = 4;
  var LOAD_MORE_BATCH = 6;
  var SCROLL_TOP_TRIGGER_PX = 180;
  var SCROLL_LOAD_COOLDOWN_MS = 140;
  var historyCache = /* @__PURE__ */ new Map();
  var inFlightKeys = /* @__PURE__ */ new Set();
  var failedUntil = /* @__PURE__ */ new Map();
  var collapsedState = /* @__PURE__ */ new Map();
  var visibleCountMap = /* @__PURE__ */ new Map();
  var autoScrolledIds = /* @__PURE__ */ new Set();
  var lastActiveConvId = null;
  var pendingAnchor = null;
  var activeScrollCleanup = null;
  var boundScrollTarget = null;
  var boundScrollConvId = null;
  var lastLoadTriggerAt = 0;
  function detachScrollLoader() {
    if (activeScrollCleanup) {
      activeScrollCleanup();
      activeScrollCleanup = null;
    }
    boundScrollTarget = null;
    boundScrollConvId = null;
  }
  function findRealScrollViewport(convView) {
    const primaryMatches = Array.from(
      convView.querySelectorAll(
        '[data-testid="autoscroll-viewport"], [data-ag-autoscroll="true"], .agy-scroll-viewport, .conv-scroll'
      )
    );
    for (const el of primaryMatches) {
      if (!isHtmlElement(el) || isOwnedElement(el)) continue;
      if (el.closest('[data-testid="agent-input-box"], .atk-top-strip')) continue;
      return el;
    }
    const fallbackMatches = Array.from(convView.querySelectorAll(".overflow-y-auto"));
    for (const el of fallbackMatches) {
      if (!isHtmlElement(el) || isOwnedElement(el)) continue;
      if (el.closest('[data-testid="agent-input-box"], .atk-top-strip, [role="dialog"], [role="menu"]')) {
        continue;
      }
      return el;
    }
    return null;
  }
  function resolveMountTarget(doc, convView) {
    const vp = findRealScrollViewport(convView);
    if (vp) {
      findDirectChildByClass(convView, FALLBACK_SCROLLER_CLASS)?.remove();
      for (let i = 0; i < vp.children.length; i++) {
        const child = vp.children[i];
        if (!isHtmlElement(child) || isOwnedElement(child)) continue;
        if (child.classList.contains("mx-auto")) {
          return {
            host: child,
            scrollEl: vp,
            inColumn: true,
            isFallbackScroller: false
          };
        }
      }
      return {
        host: vp,
        scrollEl: vp,
        inColumn: vp.classList.contains("conv-scroll"),
        isFallbackScroller: false
      };
    }
    let scroller = findDirectChildByClass(convView, FALLBACK_SCROLLER_CLASS);
    if (!scroller) {
      scroller = markOwned(doc.createElement("div"));
      scroller.className = FALLBACK_SCROLLER_CLASS;
      const topStrip = findDirectChildByClass(convView, "atk-top-strip");
      if (topStrip) {
        topStrip.after(scroller);
      } else {
        convView.prepend(scroller);
      }
    }
    return {
      host: scroller,
      scrollEl: scroller,
      inColumn: false,
      isFallbackScroller: true
    };
  }
  function clearHistoryFromView(convView) {
    detachScrollLoader();
    for (const el of convView.querySelectorAll(`.${HISTORY_ROOT_CLASS}`)) {
      el.remove();
    }
    for (const scroller of convView.querySelectorAll(`.${FALLBACK_SCROLLER_CLASS}`)) {
      scroller.remove();
    }
  }
  function copyTextSafe(win, text) {
    try {
      const clip = win.navigator?.clipboard;
      if (clip && typeof clip.writeText === "function") {
        void clip.writeText(text).catch(() => {
        });
      }
    } catch {
    }
  }
  function resolveDisplayParentTitle(ctx, parentId, fallbackTitle) {
    const strings = ctx.getStrings();
    const live = ctx.host.readConversations(strings.untitled).find((c) => c.id === parentId);
    if (live?.title && live.title !== strings.untitled) return live.title;
    if (fallbackTitle && fallbackTitle !== "Untitled") return fallbackTitle;
    return strings.untitled;
  }
  function requestLoadMore(ctx, convId, totalTurns, scrollEl, loadAll) {
    const current = visibleCountMap.get(convId) ?? Math.min(totalTurns, INITIAL_VISIBLE_TURNS);
    if (current >= totalTurns) return false;
    const nextCount = loadAll ? totalTurns : Math.min(totalTurns, current + LOAD_MORE_BATCH);
    if (nextCount <= current) return false;
    visibleCountMap.set(convId, nextCount);
    pendingAnchor = {
      scrollEl,
      prevHeight: scrollEl.scrollHeight,
      prevTop: scrollEl.scrollTop
    };
    branchHistoryFeature.sync(ctx);
    return true;
  }
  function bindScrollUpLoader(ctx, convId, totalTurns, scrollEl, hasMore) {
    if (!hasMore) {
      if (boundScrollConvId === convId) {
        detachScrollLoader();
      }
      return;
    }
    if (boundScrollTarget === scrollEl && boundScrollConvId === convId) return;
    detachScrollLoader();
    boundScrollTarget = scrollEl;
    boundScrollConvId = convId;
    let lastTop = scrollEl.scrollTop;
    const tryLoad = () => {
      const now = Date.now();
      if (now - lastLoadTriggerAt < SCROLL_LOAD_COOLDOWN_MS) return;
      if (collapsedState.get(convId)) return;
      lastLoadTriggerAt = now;
      requestLoadMore(ctx, convId, totalTurns, scrollEl, false);
    };
    const onScroll = () => {
      const curTop = scrollEl.scrollTop;
      const scrollingUp = curTop < lastTop;
      lastTop = curTop;
      if (scrollingUp && curTop <= SCROLL_TOP_TRIGGER_PX) {
        tryLoad();
      }
    };
    const onWheel = (evt) => {
      if (evt.deltaY < 0 && scrollEl.scrollTop <= SCROLL_TOP_TRIGGER_PX) {
        tryLoad();
      }
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    scrollEl.addEventListener("wheel", onWheel, { passive: true });
    activeScrollCleanup = () => {
      scrollEl.removeEventListener("scroll", onScroll);
      scrollEl.removeEventListener("wheel", onWheel);
    };
  }
  function scheduleInitialBottomScroll(win, scrollEl) {
    let userTouched = false;
    const cancel = () => {
      userTouched = true;
      cleanup();
    };
    const cleanup = () => {
      scrollEl.removeEventListener("wheel", cancel);
      scrollEl.removeEventListener("pointerdown", cancel);
      scrollEl.removeEventListener("touchstart", cancel);
    };
    scrollEl.addEventListener("wheel", cancel, { passive: true, once: true });
    scrollEl.addEventListener("pointerdown", cancel, { passive: true, once: true });
    scrollEl.addEventListener("touchstart", cancel, { passive: true, once: true });
    const pinOnce = () => {
      if (userTouched || !scrollEl.isConnected) return;
      if (scrollEl.scrollHeight > scrollEl.clientHeight) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
    };
    if (typeof win.requestAnimationFrame === "function") {
      win.requestAnimationFrame(pinOnce);
    } else {
      setTimeout(pinOnce, 0);
    }
    setTimeout(pinOnce, 90);
    setTimeout(() => {
      pinOnce();
      cleanup();
    }, 220);
  }
  function buildHistoryDom(ctx, payload, visibleCount, collapsed, effectiveHydrated, mount, sig) {
    const { doc, win } = ctx;
    const strings = ctx.getStrings();
    const parentTitle = resolveDisplayParentTitle(ctx, payload.parentId, payload.parentTitle);
    const total = payload.turns.length;
    const sliceStart = Math.max(0, total - Math.max(1, visibleCount));
    const visibleTurns = total > 0 ? payload.turns.slice(sliceStart) : [];
    const hiddenCount = sliceStart;
    const root = markOwned(doc.createElement("section"));
    root.className = HISTORY_ROOT_CLASS;
    root.setAttribute("data-atk-sig", sig);
    root.setAttribute("data-atk-in-column", mount.inColumn ? "1" : "0");
    root.setAttribute("data-collapsed", collapsed ? "true" : "false");
    root.setAttribute("aria-label", strings.historyBanner(parentTitle, total));
    const header = markOwned(doc.createElement("div"));
    header.className = "atk-hist-header";
    const headerLeft = doc.createElement("div");
    headerLeft.className = "atk-hist-header-left";
    const toggleMain = markOwned(doc.createElement("button"));
    toggleMain.type = "button";
    toggleMain.className = "atk-hist-toggle-main";
    toggleMain.setAttribute("aria-expanded", String(!collapsed));
    const chevWrap = doc.createElement("span");
    chevWrap.className = "atk-hist-chevron";
    chevWrap.appendChild(createIcon(doc, "chevronRight", 13));
    const forkIcon = createIcon(doc, "fork", 13);
    forkIcon.classList.add("atk-hist-fork-icon");
    const summary = doc.createElement("span");
    summary.className = "atk-hist-summary";
    summary.textContent = strings.historyBanner(parentTitle, total);
    toggleMain.append(chevWrap, forkIcon, summary);
    toggleMain.addEventListener("click", (evt) => {
      evt.stopPropagation();
      collapsedState.set(payload.conversationId, !collapsed);
      ctx.syncAll();
    });
    headerLeft.appendChild(toggleMain);
    if (!effectiveHydrated) {
      const badge = doc.createElement("span");
      badge.className = "atk-hist-status-pill";
      badge.textContent = strings.historyPendingHint;
      headerLeft.appendChild(badge);
    }
    const headerActions = doc.createElement("div");
    headerActions.className = "atk-hist-header-actions";
    if (payload.parentId) {
      const sourceBtn = markOwned(doc.createElement("button"));
      sourceBtn.type = "button";
      sourceBtn.className = "atk-hist-header-btn";
      sourceBtn.append(
        doc.createTextNode(strings.historyOpenSource),
        createIcon(doc, "externalLink", 11)
      );
      sourceBtn.title = `${strings.breadcrumbParentPrefix}: ${parentTitle}`;
      sourceBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        ctx.host.navigateToConversation(payload.parentId);
      });
      headerActions.appendChild(sourceBtn);
    }
    const foldBtn = markOwned(doc.createElement("button"));
    foldBtn.type = "button";
    foldBtn.className = "atk-hist-header-btn";
    foldBtn.textContent = collapsed ? strings.historyExpand : strings.historyCollapse;
    foldBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      collapsedState.set(payload.conversationId, !collapsed);
      ctx.syncAll();
    });
    headerActions.appendChild(foldBtn);
    header.append(headerLeft, headerActions);
    root.appendChild(header);
    const body = doc.createElement("div");
    body.className = "atk-hist-body";
    body.setAttribute("data-collapsed", collapsed ? "true" : "false");
    const bodyInner = doc.createElement("div");
    bodyInner.className = "atk-hist-body-inner";
    if (visibleTurns.length === 0) {
      const emptyEl = doc.createElement("div");
      emptyEl.className = "atk-hist-empty";
      emptyEl.textContent = strings.historyEmptyNotice;
      bodyInner.appendChild(emptyEl);
    } else {
      if (hiddenCount > 0) {
        const loadMoreBar = markOwned(doc.createElement("div"));
        loadMoreBar.className = "atk-hist-load-more";
        loadMoreBar.setAttribute("data-atk-remaining", String(hiddenCount));
        const moreBtn = markOwned(doc.createElement("button"));
        moreBtn.type = "button";
        moreBtn.className = "atk-hist-load-more-btn";
        moreBtn.textContent = `\u2191 ${strings.historyLoadEarlier}`;
        moreBtn.addEventListener("click", (evt) => {
          evt.stopPropagation();
          requestLoadMore(ctx, payload.conversationId, total, mount.scrollEl, false);
        });
        const allBtn = markOwned(doc.createElement("button"));
        allBtn.type = "button";
        allBtn.className = "atk-hist-load-all-btn";
        allBtn.textContent = strings.historyLoadAll;
        allBtn.addEventListener("click", (evt) => {
          evt.stopPropagation();
          requestLoadMore(ctx, payload.conversationId, total, mount.scrollEl, true);
        });
        loadMoreBar.append(moreBtn, allBtn);
        bodyInner.appendChild(loadMoreBar);
      }
      const sourceIds = new Set(payload.turns.map((t) => t.sourceConversationId).filter(Boolean));
      const hasMultiSegments = sourceIds.size > 1;
      let prevSourceId = "";
      const mdOpts = {
        onNavigateConversation: (cid) => {
          ctx.host.navigateToConversation(cid);
        },
        onCopyText: (text, kind) => {
          copyTextSafe(win, text);
          if (kind === "path") {
            ctx.toast.show(strings.copiedPathToast, "info");
          }
        },
        copyLabel: strings.copyCode,
        copiedLabel: strings.copiedCode
      };
      for (let i = 0; i < visibleTurns.length; i++) {
        const turn = visibleTurns[i];
        if (hasMultiSegments && turn.sourceConversationId && turn.sourceConversationId !== prevSourceId) {
          prevSourceId = turn.sourceConversationId;
          const segTitle = resolveDisplayParentTitle(ctx, turn.sourceConversationId, turn.sourceTitle);
          const seg = doc.createElement("div");
          seg.className = "atk-hist-segment";
          const segBtn = markOwned(doc.createElement("button"));
          segBtn.type = "button";
          segBtn.className = "atk-hist-segment-btn";
          segBtn.append(createIcon(doc, "splitElbow", 11), doc.createTextNode(strings.historySegmentFrom(segTitle)));
          segBtn.addEventListener("click", (evt) => {
            evt.stopPropagation();
            ctx.host.navigateToConversation(turn.sourceConversationId);
          });
          seg.appendChild(segBtn);
          bodyInner.appendChild(seg);
        }
        const turnEl = doc.createElement("article");
        turnEl.className = "atk-hist-turn";
        if (turn.userText) {
          const userRow = doc.createElement("div");
          userRow.className = "atk-hist-user-row";
          const bubble = doc.createElement("div");
          bubble.className = "atk-hist-user-bubble";
          bubble.textContent = turn.userText;
          userRow.appendChild(bubble);
          turnEl.appendChild(userRow);
        }
        if (turn.toolNames.length > 0) {
          const toolsRow = doc.createElement("div");
          toolsRow.className = "atk-hist-tools";
          const preview = turn.toolNames.length > 4 ? `${turn.toolNames.slice(0, 4).join(", ")} +${turn.toolNames.length - 4}` : turn.toolNames.join(", ");
          toolsRow.textContent = strings.historyToolsUsed(turn.toolNames.length, preview);
          toolsRow.title = turn.toolNames.join(", ");
          turnEl.appendChild(toolsRow);
        }
        if (turn.assistantText) {
          const assistantEl = doc.createElement("div");
          assistantEl.className = "atk-hist-assistant";
          assistantEl.appendChild(renderMarkdownToFragment(doc, turn.assistantText, mdOpts));
          turnEl.appendChild(assistantEl);
        }
        bodyInner.appendChild(turnEl);
      }
    }
    body.appendChild(bodyInner);
    root.appendChild(body);
    const divider = doc.createElement("div");
    divider.className = "atk-hist-divider";
    const lineL = doc.createElement("span");
    lineL.className = "atk-hist-divider-line";
    const pill = doc.createElement("span");
    pill.className = "atk-hist-divider-pill";
    pill.append(
      createIcon(doc, "splitElbow", 12),
      doc.createTextNode(strings.historyDivider(parentTitle, payload.forkTurnIndex))
    );
    const lineR = doc.createElement("span");
    lineR.className = "atk-hist-divider-line";
    divider.append(lineL, pill, lineR);
    root.appendChild(divider);
    return root;
  }
  var branchHistoryFeature = {
    id: "branchHistory",
    sync(ctx) {
      const convView = findPrimaryConversationView(ctx.doc);
      if (!convView) return;
      const activeId = ctx.host.getActiveConversationId();
      if (activeId !== lastActiveConvId) {
        if (lastActiveConvId) {
          autoScrolledIds.delete(lastActiveConvId);
        }
        detachScrollLoader();
        pendingAnchor = null;
        lastActiveConvId = activeId;
      }
      if (!activeId) {
        clearHistoryFromView(convView);
        return;
      }
      const state = ctx.getState();
      const edge = state.lineage[activeId];
      if (!edge || state.detachedIds.includes(activeId)) {
        clearHistoryFromView(convView);
        return;
      }
      const cacheKey = `${activeId}:${edge.parentId}:${edge.forkTurnIndex}`;
      if (!historyCache.has(cacheKey)) {
        const now = Date.now();
        const blockedUntil = failedUntil.get(cacheKey) ?? 0;
        if (!inFlightKeys.has(cacheKey) && now >= blockedUntil) {
          inFlightKeys.add(cacheKey);
          void ctx.rpc.call("getInheritedHistory", { conversationId: activeId }).then((res) => {
            inFlightKeys.delete(cacheKey);
            if (res.ok) {
              failedUntil.delete(cacheKey);
              historyCache.set(cacheKey, res.data ?? null);
              ctx.syncAll();
            } else {
              failedUntil.set(cacheKey, Date.now() + RETRY_COOLDOWN_MS);
            }
          }).catch(() => {
            inFlightKeys.delete(cacheKey);
            failedUntil.set(cacheKey, Date.now() + RETRY_COOLDOWN_MS);
          });
        }
        return;
      }
      const payload = historyCache.get(cacheKey);
      if (!payload) {
        clearHistoryFromView(convView);
        return;
      }
      const mount = resolveMountTarget(ctx.doc, convView);
      const hasNativeTurns = queryAll(convView, HOST_SELECTORS.agentResponse).length > 0 || Boolean(convView.querySelector('[data-testid="user-input-step"], [data-testid="user-message-bubble"]'));
      const effectiveHydrated = payload.hydrated || hasNativeTurns;
      const collapsed = collapsedState.get(activeId) ?? false;
      const total = payload.turns.length;
      const visibleCount = Math.min(
        total,
        visibleCountMap.get(activeId) ?? Math.min(total, INITIAL_VISIBLE_TURNS)
      );
      const hasMore = !collapsed && visibleCount < total;
      bindScrollUpLoader(ctx, activeId, total, mount.scrollEl, hasMore);
      const strings = ctx.getStrings();
      const parentTitle = resolveDisplayParentTitle(ctx, payload.parentId, payload.parentTitle);
      const sig = [
        cacheKey,
        collapsed ? "1" : "0",
        effectiveHydrated ? "1" : "0",
        mount.inColumn ? "1" : "0",
        String(visibleCount),
        parentTitle,
        strings.historyCollapse,
        String(total),
        payload.turns.map((t) => `${t.turnIndex}:${t.userText.length}:${t.assistantText.length}`).join(",")
      ].join("|");
      const existingAll = Array.from(convView.querySelectorAll(`.${HISTORY_ROOT_CLASS}`));
      const currentEl = findDirectChildByClass(mount.host, HISTORY_ROOT_CLASS);
      for (const el of existingAll) {
        if (el !== currentEl) el.remove();
      }
      if (currentEl && currentEl.getAttribute("data-atk-sig") === sig) {
        if (mount.host.firstElementChild !== currentEl) {
          mount.host.prepend(currentEl);
        }
        return;
      }
      const nextEl = buildHistoryDom(ctx, payload, visibleCount, collapsed, effectiveHydrated, mount, sig);
      if (currentEl) {
        currentEl.replaceWith(nextEl);
      } else {
        mount.host.prepend(nextEl);
      }
      if (pendingAnchor && pendingAnchor.scrollEl === mount.scrollEl) {
        const { prevHeight, prevTop } = pendingAnchor;
        pendingAnchor = null;
        const delta = mount.scrollEl.scrollHeight - prevHeight;
        if (delta > 0) {
          mount.scrollEl.scrollTop = prevTop + delta;
        }
        return;
      }
      if (!hasNativeTurns && !collapsed && total > 0 && !autoScrolledIds.has(activeId)) {
        autoScrolledIds.add(activeId);
        scheduleInitialBottomScroll(ctx.win, mount.scrollEl);
      }
    },
    unmount(ctx) {
      detachScrollLoader();
      pendingAnchor = null;
      for (const el of ctx.doc.querySelectorAll(`.${HISTORY_ROOT_CLASS}`)) {
        el.remove();
      }
      for (const scroller of ctx.doc.querySelectorAll(`.${FALLBACK_SCROLLER_CLASS}`)) {
        scroller.remove();
      }
      historyCache.clear();
      inFlightKeys.clear();
      failedUntil.clear();
      collapsedState.clear();
      visibleCountMap.clear();
      autoScrolledIds.clear();
      lastActiveConvId = null;
    }
  };

  // src/core/lineage-tree.ts
  var MAX_VISUAL_DEPTH = 4;
  function wouldCreateCycle(childId, candidateParentId, parentById) {
    let cursor = candidateParentId;
    const visited = /* @__PURE__ */ new Set([childId]);
    while (cursor) {
      if (visited.has(cursor)) return true;
      visited.add(cursor);
      cursor = parentById.get(cursor);
    }
    return false;
  }
  function buildConversationForest(conversations, lineage, collapsedIds, detachedIds = []) {
    const collapsedSet = collapsedIds instanceof Set ? collapsedIds : new Set(collapsedIds);
    const detachedSet = detachedIds instanceof Set ? detachedIds : new Set(detachedIds);
    const convById = /* @__PURE__ */ new Map();
    const inputOrder = /* @__PURE__ */ new Map();
    for (let i = 0; i < conversations.length; i++) {
      const conv = conversations[i];
      if (!conv || !conv.id || convById.has(conv.id)) continue;
      convById.set(conv.id, conv);
      inputOrder.set(conv.id, i);
    }
    const parentById = /* @__PURE__ */ new Map();
    const turnByChildId = /* @__PURE__ */ new Map();
    for (const conv of convById.values()) {
      if (detachedSet.has(conv.id)) continue;
      const edge = Object.prototype.hasOwnProperty.call(lineage, conv.id) ? lineage[conv.id] : void 0;
      const candidateParentId = edge?.parentId || conv.forkParentConversationId || "";
      if (!candidateParentId || candidateParentId === conv.id || !convById.has(candidateParentId)) {
        continue;
      }
      if (!wouldCreateCycle(conv.id, candidateParentId, parentById)) {
        parentById.set(conv.id, candidateParentId);
        if (typeof edge?.forkTurnIndex === "number" && edge.forkTurnIndex > 0) {
          turnByChildId.set(conv.id, edge.forkTurnIndex);
        }
      }
    }
    const nodeMap = /* @__PURE__ */ new Map();
    for (const conv of convById.values()) {
      const parentId = parentById.get(conv.id) ?? null;
      nodeMap.set(conv.id, {
        conversation: conv,
        parentId,
        forkTurnIndex: turnByChildId.get(conv.id),
        depth: 0,
        visualDepth: 0,
        collapsed: collapsedSet.has(conv.id),
        children: [],
        descendantCount: 0,
        hasRunningDescendant: false
      });
    }
    const rootNodes = [];
    for (const node of nodeMap.values()) {
      if (node.parentId && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId).children.push(node);
      } else {
        rootNodes.push(node);
      }
    }
    rootNodes.sort(
      (a, b) => (inputOrder.get(a.conversation.id) ?? 0) - (inputOrder.get(b.conversation.id) ?? 0)
    );
    const sortChildren = (node) => {
      node.children.sort((a, b) => {
        const ea = lineage[a.conversation.id]?.createdAt ?? a.conversation.updatedAt;
        const eb = lineage[b.conversation.id]?.createdAt ?? b.conversation.updatedAt;
        if (ea !== eb) return ea - eb;
        return (inputOrder.get(a.conversation.id) ?? 0) - (inputOrder.get(b.conversation.id) ?? 0);
      });
      for (const child of node.children) sortChildren(child);
    };
    for (const root of rootNodes) sortChildren(root);
    const attachedChildIds = /* @__PURE__ */ new Set();
    const finalizeNode = (node, depth) => {
      node.depth = depth;
      node.visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
      let totalDescendants = 0;
      let anyChildRunning = false;
      for (const child of node.children) {
        attachedChildIds.add(child.conversation.id);
        finalizeNode(child, depth + 1);
        totalDescendants += 1 + child.descendantCount;
        if (child.conversation.running || child.hasRunningDescendant) {
          anyChildRunning = true;
        }
      }
      node.descendantCount = totalDescendants;
      node.hasRunningDescendant = anyChildRunning;
    };
    for (const root of rootNodes) finalizeNode(root, 0);
    const byId = {};
    const childrenOf = {};
    for (const [id, node] of nodeMap.entries()) {
      byId[id] = node;
      childrenOf[id] = node.children;
    }
    return {
      roots: rootNodes,
      byId,
      childrenOf,
      attachedChildIds
    };
  }
  function getAncestors(forest, conversationId) {
    const result = [];
    let cursor = forest.byId[conversationId]?.parentId ?? null;
    const seen = /* @__PURE__ */ new Set([conversationId]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const node = forest.byId[cursor];
      if (!node) break;
      result.unshift(node);
      cursor = node.parentId;
    }
    return result;
  }
  function getBranchContext(forest, conversationId) {
    const node = forest.byId[conversationId] ?? null;
    if (!node) {
      return {
        node: null,
        ancestors: [],
        parent: null,
        siblings: [],
        children: [],
        hasFamily: false
      };
    }
    const ancestors = getAncestors(forest, conversationId);
    const parent = node.parentId ? forest.byId[node.parentId] ?? null : null;
    const siblings = parent ? [...parent.children] : [];
    const children = [...node.children];
    const hasFamily = Boolean(parent || children.length > 0);
    return {
      node,
      ancestors,
      parent,
      siblings,
      children,
      hasFamily
    };
  }
  function collectDescendantIds(forest, conversationId) {
    const root = forest.byId[conversationId];
    if (!root) return [];
    const result = [];
    const walk = (node) => {
      for (const child of node.children) {
        walk(child);
        result.push(child.conversation.id);
      }
    };
    walk(root);
    return result;
  }

  // src/ui/components/slots.ts
  var TURN_BAR_CLASS = "atk-turn-bar";
  var TOP_STRIP_CLASS = "atk-top-strip";
  function ensureTurnActionBar(doc, responseEl) {
    const existing = findDirectChildByClass(responseEl, TURN_BAR_CLASS);
    if (existing) return existing;
    const bar = markOwned(doc.createElement("div"));
    bar.className = TURN_BAR_CLASS;
    responseEl.appendChild(bar);
    return bar;
  }
  function pruneEmptyTurnActionBar(responseEl) {
    const bar = findDirectChildByClass(responseEl, TURN_BAR_CLASS);
    if (bar && bar.children.length === 0) {
      bar.remove();
    }
  }
  function ensureTopStrip(doc, convView) {
    const existing = findDirectChildByClass(convView, TOP_STRIP_CLASS);
    if (existing) return existing;
    const strip = markOwned(doc.createElement("div"));
    strip.className = TOP_STRIP_CLASS;
    const left = markOwned(doc.createElement("div"));
    left.className = "atk-top-strip-left";
    const right = markOwned(doc.createElement("div"));
    right.className = "atk-top-strip-right";
    strip.append(left, right);
    convView.prepend(strip);
    return strip;
  }
  function pruneEmptyTopStrip(convView) {
    const strip = findDirectChildByClass(convView, TOP_STRIP_CLASS);
    if (!strip) return;
    const left = findDirectChildByClass(strip, "atk-top-strip-left");
    const right = findDirectChildByClass(strip, "atk-top-strip-right");
    if ((left?.children.length ?? 0) === 0 && (right?.children.length ?? 0) === 0) {
      strip.remove();
    }
  }

  // src/ui/features/breadcrumb-bar.ts
  var CRUMB_INNER_CLASS = "atk-breadcrumb-inner";
  function buildBranchPill(ctx, node, isCurrent) {
    const pill = markOwned(ctx.doc.createElement("button"));
    pill.type = "button";
    pill.className = isCurrent ? "atk-branch-pill is-current" : "atk-branch-pill";
    pill.title = node.conversation.title;
    if (node.conversation.running) {
      const dot = ctx.doc.createElement("span");
      dot.className = "atk-running-dot";
      pill.appendChild(dot);
    }
    const txt = ctx.doc.createElement("span");
    txt.className = "atk-branch-pill-text";
    txt.textContent = node.conversation.title;
    pill.appendChild(txt);
    if (!isCurrent) {
      pill.addEventListener("click", (evt) => {
        evt.stopPropagation();
        ctx.host.navigateToConversation(node.conversation.id);
      });
    }
    return pill;
  }
  var breadcrumbBarFeature = {
    id: "breadcrumbBar",
    sync(ctx) {
      const convView = findPrimaryConversationView(ctx.doc);
      if (!convView) return;
      const activeId = ctx.host.getActiveConversationId();
      if (!activeId) {
        convView.querySelector(`.${CRUMB_INNER_CLASS}`)?.remove();
        pruneEmptyTopStrip(convView);
        return;
      }
      const state = ctx.getState();
      const strings = ctx.getStrings();
      const conversations = ctx.host.readConversations(strings.untitled);
      const forest = buildConversationForest(
        conversations,
        state.lineage,
        state.collapsedIds,
        state.detachedIds
      );
      const branchCtx = getBranchContext(forest, activeId);
      if (!branchCtx.hasFamily || !branchCtx.node) {
        convView.querySelector(`.${CRUMB_INNER_CLASS}`)?.remove();
        pruneEmptyTopStrip(convView);
        return;
      }
      const strip = ensureTopStrip(ctx.doc, convView);
      const leftSlot = strip.querySelector(".atk-top-strip-left");
      if (!leftSlot) return;
      const sigParts = [
        activeId,
        strings.breadcrumbParentPrefix,
        ...branchCtx.ancestors.map((a) => `${a.conversation.id}:${a.conversation.title}`),
        ...branchCtx.siblings.map(
          (s) => `${s.conversation.id}:${s.conversation.title}:${s.conversation.running ? 1 : 0}`
        ),
        ...branchCtx.children.map(
          (c) => `${c.conversation.id}:${c.conversation.title}:${c.conversation.running ? 1 : 0}`
        )
      ];
      const nextSig = sigParts.join("|");
      const existingInner = leftSlot.querySelector(`.${CRUMB_INNER_CLASS}`);
      if (existingInner && existingInner.getAttribute("data-atk-sig") === nextSig) {
        return;
      }
      const inner = markOwned(ctx.doc.createElement("div"));
      inner.className = `${CRUMB_INNER_CLASS} atk-crumb-pills`;
      inner.setAttribute("data-atk-sig", nextSig);
      if (branchCtx.ancestors.length > 0) {
        for (let i = 0; i < branchCtx.ancestors.length; i++) {
          const anc = branchCtx.ancestors[i];
          const ancBtn = markOwned(ctx.doc.createElement("button"));
          ancBtn.type = "button";
          ancBtn.className = "atk-crumb-parent";
          ancBtn.setAttribute("data-atk-crumb-id", anc.conversation.id);
          ancBtn.title = `${strings.breadcrumbParentPrefix}: ${anc.conversation.title}`;
          const pText = ctx.doc.createElement("span");
          pText.className = "atk-crumb-parent-label";
          pText.textContent = anc.conversation.title;
          if (i === 0) {
            ancBtn.append(createIcon(ctx.doc, "arrowUpLeft", 12), pText);
          } else {
            ancBtn.append(pText);
          }
          ancBtn.addEventListener("click", (evt) => {
            evt.stopPropagation();
            ctx.host.navigateToConversation(anc.conversation.id);
          });
          inner.appendChild(ancBtn);
          const sep = ctx.doc.createElement("span");
          sep.className = "atk-crumb-sep";
          sep.textContent = "/";
          inner.appendChild(sep);
        }
        for (const sib of branchCtx.siblings) {
          inner.appendChild(buildBranchPill(ctx, sib, sib.conversation.id === activeId));
        }
        if (branchCtx.children.length > 0) {
          const childSep = ctx.doc.createElement("span");
          childSep.className = "atk-crumb-sep";
          childSep.textContent = "\u2192";
          inner.appendChild(childSep);
          for (const child of branchCtx.children) {
            inner.appendChild(buildBranchPill(ctx, child, false));
          }
        }
      } else {
        inner.appendChild(buildBranchPill(ctx, branchCtx.node, true));
        const sep = ctx.doc.createElement("span");
        sep.className = "atk-crumb-sep";
        sep.textContent = "\u2192";
        inner.appendChild(sep);
        for (const child of branchCtx.children) {
          inner.appendChild(buildBranchPill(ctx, child, false));
        }
      }
      leftSlot.replaceChildren(inner);
    },
    unmount(ctx) {
      for (const inner of ctx.doc.querySelectorAll(`.${CRUMB_INNER_CLASS}`)) {
        const convView = inner.closest(".atk-top-strip")?.parentElement;
        inner.remove();
        if (convView) pruneEmptyTopStrip(convView);
      }
    }
  };

  // src/ui/features/sidebar-tree.ts
  var HIDE_STYLE_ID = "atk-hide-attached-children-css";
  var CHEVRON_CLASS = "atk-tree-chevron";
  var LEAD_CLASS = "atk-tree-lead";
  var META_CLASS = "atk-tree-parent-meta";
  var PARENT_ROW_CLASS = "atk-tree-parent-row";
  var PARENT_HOVER_CLASS = "atk-tree-parent-hover-actions";
  var CHILDREN_CLASS = "atk-tree-children";
  var TOOLBAR_CLASS = "atk-tree-toolbar";
  var HEADER_HOST_ATTR = "data-atk-header-host";
  var ROOT_CHILDREN_ATTR = "data-atk-root-children";
  var HIDDEN_CHILD_ATTR = "data-atk-hidden-child";
  var HEADER_HOST_SELECTOR = '.sec-title, [data-testid="pinned-section-header"], [data-testid="section-header"], [data-testid="coordinator-section-header"]';
  var NON_ROW_WRAPPER_SELECTOR = '[data-testid="conversation-list-sidebar"], [data-sidebar-section-drop-id], [data-sidebar-section-id], [role="list"]';
  var SECTION_HEADER_INSIDE_SELECTOR = '[data-testid="section-header"], [data-testid="project-header"], [data-testid="pinned-section-header"], [data-testid="coordinator-section-header"]';
  function cssEscape(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return value.replace(/["\\]/g, "\\$&");
  }
  function stopHostBubble(el) {
    for (const evtType of ["pointerdown", "mousedown", "mouseup", "pointerup", "click", "dblclick", "auxclick"]) {
      el.addEventListener(evtType, (evt) => {
        evt.stopPropagation();
      });
    }
    el.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      evt.stopImmediatePropagation();
    });
  }
  function isVirtualizedPositionedElement(el) {
    if (el.hasAttribute("data-index")) return true;
    const pos = el.style?.position || "";
    if (pos === "absolute" || pos === "fixed") return true;
    const tf = el.style?.transform || "";
    return /translate(?:3d|Y)\s*\(/i.test(tf);
  }
  function resolveRowMountAnchor(row, listEl) {
    let anchor = row;
    while (anchor.parentElement && anchor.parentElement !== listEl) {
      if (isVirtualizedPositionedElement(anchor)) break;
      const parent = anchor.parentElement;
      if (!isHtmlElement(parent)) break;
      if (parent.matches(NON_ROW_WRAPPER_SELECTOR)) break;
      if (isVirtualizedPositionedElement(parent)) break;
      if (parent.querySelector(SECTION_HEADER_INSIDE_SELECTOR)) break;
      const nativeRowsInParent = queryAll(parent, HOST_SELECTORS.sidebarRow).filter(
        (el) => !isOwnedElement(el)
      );
      if (nativeRowsInParent.length !== 1) break;
      anchor = parent;
    }
    return anchor;
  }
  function isProjectsHeader(el) {
    const title = (el.getAttribute("data-title") || el.textContent || "").trim().toLowerCase();
    if (!title) return false;
    return /^(?:projects?|项目|项目列表|workspaces?|工作区)$/.test(title);
  }
  function isConversationsHeader(el) {
    if (el.classList.contains("sec-title")) return true;
    const tid = el.getAttribute("data-testid") || "";
    if (tid === "pinned-section-header" || tid === "coordinator-section-header") return true;
    const title = (el.getAttribute("data-title") || el.textContent || "").trim().toLowerCase();
    return /(?:conversation|thread|chat|recent|会话|对话|最近)/i.test(title);
  }
  function findConversationHeaderHost(firstList) {
    const prevEl = firstList.previousElementSibling;
    if (prevEl && isHtmlElement(prevEl) && prevEl.matches(HEADER_HOST_SELECTOR) && !isProjectsHeader(prevEl)) {
      return prevEl;
    }
    const innerHeaders = Array.from(firstList.querySelectorAll(HEADER_HOST_SELECTOR)).filter(
      (el) => isHtmlElement(el) && !isOwnedElement(el) && !isProjectsHeader(el)
    );
    const preferred = innerHeaders.find((el) => isConversationsHeader(el));
    return preferred ?? innerHeaders[0] ?? null;
  }
  function syncHideStyle(doc, hiddenIds) {
    const head = doc.head || doc.documentElement;
    if (!head) return;
    const sorted = [...hiddenIds].sort();
    let styleEl = doc.getElementById(HIDE_STYLE_ID);
    if (sorted.length === 0) {
      styleEl?.remove();
      return;
    }
    const selectors = [];
    for (const id of sorted) {
      const esc = cssEscape(id);
      selectors.push(
        `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-cascade-id="${esc}"]:not([data-agy-thread-kit="1"])`,
        `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-conv-id="${esc}"]:not([data-agy-thread-kit="1"])`,
        `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-conversation-id="${esc}"]:not([data-agy-thread-kit="1"])`
      );
    }
    const cssText = `${selectors.join(",\n")}{display:none !important;}`;
    if (!styleEl) {
      styleEl = markOwned(doc.createElement("style"));
      styleEl.id = HIDE_STYLE_ID;
      head.appendChild(styleEl);
    }
    if (styleEl.textContent !== cssText) {
      styleEl.textContent = cssText;
    }
  }
  async function promptRename(ctx, anchorEl, node) {
    const strings = ctx.getStrings();
    const nextTitle = await ctx.popovers.openPrompt({
      anchorEl,
      title: strings.renameTitle,
      placeholder: strings.renamePlaceholder,
      initialValue: node.conversation.title,
      confirmLabel: strings.confirm,
      cancelLabel: strings.cancel
    });
    if (!nextTitle || nextTitle === node.conversation.title) return;
    const res = await ctx.rpc.call("renameConversation", {
      conversationId: node.conversation.id,
      title: nextTitle
    });
    if (res.state) ctx.applyState(res.state);
    if (!res.ok) {
      ctx.toast.show(strings.renameFailed(res.error || "Unknown error"), "error");
    }
  }
  async function confirmAndArchive(ctx, anchorEl, ids, isBatchChildren, fallbackParentId) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return;
    const strings = ctx.getStrings();
    if (isBatchChildren) {
      const confirmed = await ctx.popovers.openConfirm({
        anchorEl,
        title: strings.archiveConfirmTitle,
        message: strings.archiveConfirmBody(uniqueIds.length),
        confirmLabel: strings.confirm,
        cancelLabel: strings.cancel,
        danger: true
      });
      if (!confirmed) return;
    }
    const activeBefore = ctx.host.getActiveConversationId();
    const res = await ctx.rpc.call("archiveBranches", {
      conversationIds: uniqueIds,
      mode: "archive"
    });
    if (res.state) ctx.applyState(res.state);
    const processed = Array.isArray(res.data?.processedIds) ? res.data.processedIds : res.ok ? uniqueIds : [];
    if (!res.ok || processed.length === 0) {
      ctx.toast.show(strings.archiveFailed(res.error || "ConversationService unavailable"), "error");
      return;
    }
    ctx.toast.show(strings.archivedToast(processed.length), "success");
    if (fallbackParentId && activeBefore && processed.includes(activeBefore) && fallbackParentId !== activeBefore) {
      ctx.host.navigateToConversation(fallbackParentId);
    }
  }
  async function confirmAndDeleteBranch(ctx, anchorEl, node) {
    const cid = node.conversation.id;
    const strings = ctx.getStrings();
    const confirmed = await ctx.popovers.openConfirm({
      anchorEl,
      title: strings.deleteConfirmTitle,
      message: strings.deleteConfirmBody(node.conversation.title, node.children.length),
      confirmLabel: strings.deleteBranch,
      cancelLabel: strings.cancel,
      danger: true
    });
    if (!confirmed) return;
    const activeBefore = ctx.host.getActiveConversationId();
    const res = await ctx.rpc.call("archiveBranches", {
      conversationIds: [cid],
      mode: "delete"
    });
    if (res.state) ctx.applyState(res.state);
    const processed = Array.isArray(res.data?.processedIds) ? res.data.processedIds : res.ok ? [cid] : [];
    if (!res.ok || !processed.includes(cid)) {
      ctx.toast.show(strings.deleteFailed(res.error || "ConversationService unavailable"), "error");
      return;
    }
    ctx.toast.show(strings.deletedToast(node.conversation.title), "success");
    if (activeBefore === cid && node.parentId) {
      ctx.host.navigateToConversation(node.parentId);
    }
  }
  function openBranchMenu(ctx, anchor, node) {
    const strings = ctx.getStrings();
    const cid = node.conversation.id;
    ctx.popovers.openMenu(anchor, [
      {
        id: "rename",
        label: strings.rename,
        onSelect: () => {
          void promptRename(ctx, anchor, node);
        }
      },
      {
        id: "detach",
        label: strings.detach,
        onSelect: async () => {
          const res = await ctx.rpc.call("detachBranch", { conversationId: cid });
          if (res.state) ctx.applyState(res.state);
          if (res.ok) ctx.toast.show(strings.detachedToast, "info");
        }
      },
      {
        id: "archive",
        label: strings.archiveBranch,
        onSelect: () => {
          void confirmAndArchive(ctx, anchor, [cid], false, node.parentId);
        }
      },
      {
        id: "delete",
        label: strings.deleteBranch,
        danger: true,
        separatorBefore: true,
        onSelect: () => {
          void confirmAndDeleteBranch(ctx, anchor, node);
        }
      }
    ]);
  }
  function buildBranchRowElement(ctx, node, activeId, forest) {
    const strings = ctx.getStrings();
    const cid = node.conversation.id;
    const hasChildren = node.children.length > 0;
    const wrapper = markOwned(ctx.doc.createElement("div"));
    wrapper.className = "atk-tree-branch-item";
    wrapper.setAttribute("data-atk-branch-id", cid);
    const row = markOwned(ctx.doc.createElement("div"));
    row.className = "atk-tree-row";
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");
    row.setAttribute("data-selected", String(cid === activeId));
    row.setAttribute("data-atk-tree-id", cid);
    const lead = ctx.doc.createElement("span");
    lead.className = LEAD_CLASS;
    if (hasChildren) {
      const chev = markOwned(ctx.doc.createElement("button"));
      chev.type = "button";
      chev.className = CHEVRON_CLASS;
      chev.setAttribute("data-collapsed", String(node.collapsed));
      chev.setAttribute("aria-expanded", String(!node.collapsed));
      chev.appendChild(createIcon(ctx.doc, "chevronRight", 12));
      chev.addEventListener("pointerdown", (evt) => evt.stopPropagation());
      chev.addEventListener("mousedown", (evt) => evt.stopPropagation());
      chev.addEventListener("click", async (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const res = await ctx.rpc.call("toggleCollapse", { conversationId: cid });
        if (res.state) ctx.applyState(res.state);
      });
      lead.appendChild(chev);
    } else {
      const leafIcon = createIcon(ctx.doc, "fork", 11);
      leafIcon.classList.add("atk-tree-leaf-icon");
      lead.appendChild(leafIcon);
    }
    row.appendChild(lead);
    const titleEl = ctx.doc.createElement("span");
    titleEl.className = "atk-tree-row-title";
    titleEl.textContent = node.conversation.title;
    titleEl.title = node.conversation.title;
    row.appendChild(titleEl);
    const metaWrap = ctx.doc.createElement("div");
    metaWrap.className = "atk-tree-row-meta";
    if (node.conversation.running || node.collapsed && node.hasRunningDescendant) {
      const dot = ctx.doc.createElement("span");
      dot.className = "atk-running-dot";
      if (node.collapsed && node.hasRunningDescendant) {
        dot.title = strings.runningDescendantTitle;
      }
      metaWrap.appendChild(dot);
    }
    if (hasChildren && node.collapsed) {
      const badge = ctx.doc.createElement("span");
      badge.className = "atk-branch-badge";
      badge.title = strings.branchCountTitle(node.descendantCount);
      badge.textContent = `\u2442 ${node.descendantCount}`;
      metaWrap.appendChild(badge);
    }
    if (metaWrap.children.length > 0) {
      row.appendChild(metaWrap);
    }
    const actions = ctx.doc.createElement("div");
    actions.className = "atk-tree-row-actions";
    const moreBtn = markOwned(ctx.doc.createElement("button"));
    moreBtn.type = "button";
    moreBtn.className = "atk-tree-icon-btn";
    moreBtn.setAttribute("aria-label", strings.moreActions);
    moreBtn.setAttribute("data-atk-tip", strings.moreActions);
    moreBtn.appendChild(createIcon(ctx.doc, "more", 13));
    moreBtn.addEventListener("pointerdown", (evt) => evt.stopPropagation());
    moreBtn.addEventListener("mousedown", (evt) => evt.stopPropagation());
    moreBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      openBranchMenu(ctx, moreBtn, node);
    });
    actions.appendChild(moreBtn);
    row.appendChild(actions);
    row.addEventListener("click", (evt) => {
      evt.stopPropagation();
      ctx.host.navigateToConversation(cid);
    });
    row.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      evt.stopImmediatePropagation();
      const me = evt;
      const anchor = typeof me.clientX === "number" && typeof me.clientY === "number" && (me.clientX !== 0 || me.clientY !== 0) ? { x: me.clientX, y: me.clientY } : row;
      openBranchMenu(ctx, anchor, node);
    });
    row.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        evt.stopPropagation();
        ctx.host.navigateToConversation(cid);
      }
    });
    wrapper.appendChild(row);
    if (hasChildren) {
      const childBox = markOwned(ctx.doc.createElement("div"));
      childBox.className = CHILDREN_CLASS;
      childBox.setAttribute("data-atk-depth", String(node.visualDepth));
      childBox.setAttribute("data-collapsed", String(node.collapsed));
      const inner = ctx.doc.createElement("div");
      inner.className = "atk-tree-children-inner";
      for (const child of node.children) {
        inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest));
      }
      childBox.appendChild(inner);
      wrapper.appendChild(childBox);
    }
    return wrapper;
  }
  function buildTreeSignature(node, activeId, bulkEnabled, localeTag) {
    const parts = [
      node.conversation.id,
      node.conversation.title,
      String(node.forkTurnIndex ?? ""),
      String(node.visualDepth),
      String(node.collapsed),
      String(node.conversation.running ? 1 : 0),
      String(node.hasRunningDescendant ? 1 : 0),
      String(node.conversation.id === activeId ? 1 : 0),
      String(bulkEnabled ? 1 : 0),
      localeTag
    ];
    for (const ch of node.children) {
      parts.push(buildTreeSignature(ch, activeId, bulkEnabled, localeTag));
    }
    return parts.join("");
  }
  function attachChevronAndMetaToNativeRow(ctx, nativeRow, node, bulkEnabled) {
    const strings = ctx.getStrings();
    const cid = node.conversation.id;
    nativeRow.classList.add(PARENT_ROW_CLASS);
    let lead = findDirectChildByClass(nativeRow, LEAD_CLASS);
    if (!lead) {
      lead = markOwned(ctx.doc.createElement("span"));
      lead.className = LEAD_CLASS;
      const chev2 = markOwned(ctx.doc.createElement("button"));
      chev2.type = "button";
      chev2.className = CHEVRON_CLASS;
      chev2.appendChild(createIcon(ctx.doc, "chevronRight", 12));
      chev2.addEventListener("pointerdown", (evt) => evt.stopPropagation());
      chev2.addEventListener("mousedown", (evt) => evt.stopPropagation());
      chev2.addEventListener("contextmenu", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
      });
      chev2.addEventListener("click", async (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const targetId = chev2.getAttribute("data-atk-parent-id") || "";
        if (!targetId) return;
        const res = await ctx.rpc.call("toggleCollapse", { conversationId: targetId });
        if (res.state) ctx.applyState(res.state);
      });
      lead.appendChild(chev2);
      nativeRow.prepend(lead);
    }
    const chev = findDirectChildByClass(lead, CHEVRON_CLASS);
    if (chev) {
      chev.setAttribute("data-atk-parent-id", cid);
      chev.setAttribute("data-collapsed", String(node.collapsed));
      chev.setAttribute("aria-expanded", String(!node.collapsed));
    }
    let meta = findDirectChildByClass(nativeRow, META_CLASS);
    const needBadge = node.collapsed;
    const needRunningDot = node.collapsed && node.hasRunningDescendant;
    if (!needBadge && !needRunningDot && !bulkEnabled) {
      meta?.remove();
      return;
    }
    if (!meta) {
      meta = markOwned(ctx.doc.createElement("span"));
      meta.className = META_CLASS;
      nativeRow.appendChild(meta);
    }
    const metaSig = `${cid}:${node.descendantCount}:${needBadge}:${needRunningDot}:${bulkEnabled}:${strings.archiveChildren}`;
    if (meta.getAttribute("data-atk-meta-sig") === metaSig) return;
    meta.setAttribute("data-atk-meta-sig", metaSig);
    meta.replaceChildren();
    if (needRunningDot) {
      const dot = ctx.doc.createElement("span");
      dot.className = "atk-running-dot";
      dot.title = strings.runningDescendantTitle;
      meta.appendChild(dot);
    }
    if (needBadge) {
      const badge = ctx.doc.createElement("span");
      badge.className = "atk-branch-badge";
      badge.title = strings.branchCountTitle(node.descendantCount);
      badge.textContent = `\u2442 ${node.descendantCount}`;
      meta.appendChild(badge);
    }
    if (bulkEnabled) {
      const hoverWrap = markOwned(ctx.doc.createElement("span"));
      hoverWrap.className = PARENT_HOVER_CLASS;
      const bulkBtn = markOwned(ctx.doc.createElement("button"));
      bulkBtn.type = "button";
      bulkBtn.className = "atk-tree-icon-btn";
      bulkBtn.setAttribute("data-atk-parent-id", cid);
      bulkBtn.setAttribute("aria-label", strings.archiveChildren);
      bulkBtn.setAttribute("data-atk-tip", strings.archiveChildren);
      bulkBtn.appendChild(createIcon(ctx.doc, "archive", 12));
      bulkBtn.addEventListener("pointerdown", (evt) => evt.stopPropagation());
      bulkBtn.addEventListener("mousedown", (evt) => evt.stopPropagation());
      bulkBtn.addEventListener("contextmenu", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
      });
      bulkBtn.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const targetPid = bulkBtn.getAttribute("data-atk-parent-id") || "";
        if (!targetPid) return;
        const liveConversations = ctx.host.readConversations(ctx.getStrings().untitled);
        const liveState = ctx.getState();
        const liveForest = buildConversationForest(
          liveConversations,
          liveState.lineage,
          liveState.collapsedIds,
          liveState.detachedIds
        );
        const descendants = collectDescendantIds(liveForest, targetPid).filter((id) => id !== targetPid);
        void confirmAndArchive(ctx, bulkBtn, descendants, true, targetPid);
      });
      hoverWrap.appendChild(bulkBtn);
      meta.appendChild(hoverWrap);
    }
  }
  function detachNativeParentDecorations(row) {
    row.classList.remove(PARENT_ROW_CLASS);
    findDirectChildByClass(row, LEAD_CLASS)?.remove();
    findDirectChildByClass(row, CHEVRON_CLASS)?.remove();
    findDirectChildByClass(row, META_CLASS)?.remove();
  }
  function createBulkToolbar(ctx) {
    const strings = ctx.getStrings();
    const bar = markOwned(ctx.doc.createElement("div"));
    bar.className = TOOLBAR_CLASS;
    const makeToolBtn = (iconName, tip, collapsed) => {
      const btn = markOwned(ctx.doc.createElement("button"));
      btn.type = "button";
      btn.className = "atk-tree-tool-btn";
      btn.setAttribute("data-atk-tip", tip);
      btn.setAttribute("data-atk-tip-pos", "bottom");
      btn.setAttribute("aria-label", tip);
      btn.appendChild(createIcon(ctx.doc, iconName, 12));
      btn.addEventListener("pointerdown", (evt) => evt.stopPropagation());
      btn.addEventListener("click", async (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const curConversations = ctx.host.readConversations(ctx.getStrings().untitled);
        const curForest = buildConversationForest(
          curConversations,
          ctx.getState().lineage,
          ctx.getState().collapsedIds,
          ctx.getState().detachedIds
        );
        const allParents = Object.values(curForest.byId).filter((n) => n.children.length > 0).map((n) => n.conversation.id);
        const res = await ctx.rpc.call("setCollapseAll", { parentIds: allParents, collapsed });
        if (res.state) ctx.applyState(res.state);
      });
      return btn;
    };
    bar.append(
      makeToolBtn("expandAll", strings.expandAll, false),
      makeToolBtn("collapseAll", strings.collapseAll, true)
    );
    return bar;
  }
  var sidebarTreeFeature = {
    id: "sidebarTree",
    sync(ctx) {
      const state = ctx.getState();
      const strings = ctx.getStrings();
      const bulkEnabled = state.settings.features.treeBulkActions;
      const activeId = ctx.host.getActiveConversationId();
      const conversations = ctx.host.readConversations(strings.untitled);
      const forest = buildConversationForest(
        conversations,
        state.lineage,
        state.collapsedIds,
        state.detachedIds
      );
      const parentIds = Object.values(forest.byId).filter((n) => n.children.length > 0).map((n) => n.conversation.id);
      const hiddenDescendantIds = /* @__PURE__ */ new Set();
      const lists = queryAll(ctx.doc, HOST_SELECTORS.sidebarList);
      for (const listEl of lists) {
        if (!isHtmlElement(listEl)) continue;
        const nativeRows = queryAll(listEl, HOST_SELECTORS.sidebarRow).filter(
          (el) => isHtmlElement(el) && !isOwnedElement(el)
        );
        const mountedBoxByParentId = /* @__PURE__ */ new Map();
        for (const row of nativeRows) {
          const cid = getRowConversationId(row);
          const node = cid ? forest.byId[cid] : void 0;
          if (!node || node.parentId !== null || node.children.length === 0) {
            detachNativeParentDecorations(row);
            continue;
          }
          for (const descId of collectDescendantIds(forest, cid)) {
            hiddenDescendantIds.add(descId);
          }
          attachChevronAndMetaToNativeRow(ctx, row, node, bulkEnabled);
          const mountAnchor = resolveRowMountAnchor(row, listEl);
          const sig = buildTreeSignature(node, activeId, bulkEnabled, strings.moreActions);
          const nextSib = mountAnchor.nextElementSibling;
          const existingBox = isHtmlElement(nextSib) && nextSib.classList.contains(CHILDREN_CLASS) && nextSib.getAttribute("data-atk-parent-id") === cid ? nextSib : null;
          if (existingBox && existingBox.getAttribute("data-atk-sig") === sig) {
            mountedBoxByParentId.set(cid, existingBox);
            continue;
          }
          const box = markOwned(ctx.doc.createElement("div"));
          box.className = CHILDREN_CLASS;
          box.setAttribute(ROOT_CHILDREN_ATTR, "1");
          box.setAttribute("data-atk-parent-id", cid);
          box.setAttribute("data-atk-depth", "0");
          box.setAttribute("data-atk-sig", sig);
          box.setAttribute("data-collapsed", String(node.collapsed));
          stopHostBubble(box);
          const inner = ctx.doc.createElement("div");
          inner.className = "atk-tree-children-inner";
          for (const child of node.children) {
            inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest));
          }
          box.appendChild(inner);
          if (existingBox) {
            existingBox.replaceWith(box);
          } else {
            mountAnchor.after(box);
          }
          mountedBoxByParentId.set(cid, box);
        }
        for (const orphanBox of listEl.querySelectorAll(`.${CHILDREN_CLASS}[${ROOT_CHILDREN_ATTR}="1"]`)) {
          const pid = orphanBox.getAttribute("data-atk-parent-id") || "";
          if (mountedBoxByParentId.get(pid) !== orphanBox) {
            orphanBox.remove();
          }
        }
      }
      syncHideStyle(ctx.doc, hiddenDescendantIds);
      const activeHiddenWrappers = /* @__PURE__ */ new Set();
      for (const listEl of lists) {
        if (!isHtmlElement(listEl)) continue;
        for (const row of queryAll(listEl, HOST_SELECTORS.sidebarRow)) {
          if (!isHtmlElement(row) || isOwnedElement(row)) continue;
          const cid = getRowConversationId(row);
          if (!cid || !hiddenDescendantIds.has(cid)) continue;
          const wrapper = resolveRowMountAnchor(row, listEl);
          wrapper.setAttribute(HIDDEN_CHILD_ATTR, "1");
          activeHiddenWrappers.add(wrapper);
        }
      }
      for (const stale of ctx.doc.querySelectorAll(`[${HIDDEN_CHILD_ATTR}="1"]`)) {
        if (!activeHiddenWrappers.has(stale)) {
          stale.removeAttribute(HIDDEN_CHILD_ATTR);
        }
      }
      const existingToolbar = ctx.doc.querySelector(`.${TOOLBAR_CLASS}`);
      if (!bulkEnabled || parentIds.length === 0 || lists.length === 0) {
        existingToolbar?.remove();
        for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
          h.removeAttribute(HEADER_HOST_ATTR);
        }
        return;
      }
      const firstList = lists[0];
      const headerHost = findConversationHeaderHost(firstList);
      if (existingToolbar) {
        if (headerHost && existingToolbar.parentElement !== headerHost) {
          for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
            if (h !== headerHost) h.removeAttribute(HEADER_HOST_ATTR);
          }
          headerHost.setAttribute(HEADER_HOST_ATTR, "1");
          headerHost.appendChild(existingToolbar);
        } else if (!headerHost && existingToolbar.parentElement?.hasAttribute(HEADER_HOST_ATTR)) {
          existingToolbar.parentElement.removeAttribute(HEADER_HOST_ATTR);
          if (firstList.parentElement) firstList.before(existingToolbar);
        }
        const buttons = existingToolbar.querySelectorAll(".atk-tree-tool-btn");
        if (buttons[0]) {
          buttons[0].setAttribute("data-atk-tip", strings.expandAll);
          buttons[0].setAttribute("aria-label", strings.expandAll);
        }
        if (buttons[1]) {
          buttons[1].setAttribute("data-atk-tip", strings.collapseAll);
          buttons[1].setAttribute("aria-label", strings.collapseAll);
        }
        return;
      }
      const bar = createBulkToolbar(ctx);
      if (headerHost) {
        headerHost.setAttribute(HEADER_HOST_ATTR, "1");
        headerHost.appendChild(bar);
      } else if (firstList.parentElement) {
        firstList.before(bar);
      }
    },
    unmount(ctx) {
      ctx.doc.getElementById(HIDE_STYLE_ID)?.remove();
      for (const hidden of ctx.doc.querySelectorAll(`[${HIDDEN_CHILD_ATTR}]`)) {
        hidden.removeAttribute(HIDDEN_CHILD_ATTR);
      }
      for (const row of ctx.doc.querySelectorAll(`.${PARENT_ROW_CLASS}`)) {
        row.classList.remove(PARENT_ROW_CLASS);
      }
      for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
        h.removeAttribute(HEADER_HOST_ATTR);
      }
      for (const el of ctx.doc.querySelectorAll(
        `.${LEAD_CLASS}, .${CHEVRON_CLASS}, .${META_CLASS}, .${CHILDREN_CLASS}, .${TOOLBAR_CLASS}`
      )) {
        el.remove();
      }
    }
  };

  // src/core/transcript.ts
  function normalizeMatchKey(raw) {
    if (!raw || typeof raw !== "string") return "";
    const unwrappedLinks = raw.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
    return unwrappedLinks.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  }
  function extractHeadTailKey(raw, sliceLen = 72) {
    const fullKey = normalizeMatchKey(raw);
    return {
      fullKey,
      head: fullKey.slice(0, sliceLen),
      tail: fullKey.length > sliceLen ? fullKey.slice(-sliceLen) : fullKey
    };
  }
  function keyOverlapScore(probeKey, refKey, weight, minPartial = 10) {
    if (!probeKey || !refKey) return 0;
    if (probeKey === refKey) return weight;
    const shorter = probeKey.length <= refKey.length ? probeKey : refKey;
    const longer = probeKey.length <= refKey.length ? refKey : probeKey;
    if (shorter.length >= minPartial && longer.includes(shorter)) {
      return Math.round(weight * 0.92);
    }
    if (probeKey.length >= 20 && refKey.length >= 20) {
      const pTail = probeKey.slice(-20);
      const pHead = probeKey.slice(0, 20);
      if (refKey.includes(pTail) || refKey.includes(pHead)) {
        return Math.round(weight * 0.84);
      }
    }
    return 0;
  }
  function scoreProbeAgainstTurn(probe, turn) {
    let tailBest = keyOverlapScore(probe.tailKey, turn.assistantTail, 100);
    for (const st of turn.stepTails) {
      const s = keyOverlapScore(probe.tailKey, st, 98);
      if (s > tailBest) tailBest = s;
    }
    let headBest = keyOverlapScore(probe.headKey, turn.assistantHead, 80);
    for (const sh of turn.stepHeads) {
      const s = keyOverlapScore(probe.headKey, sh, 78);
      if (s > headBest) headBest = s;
    }
    const userScore = probe.userKey && turn.userKey ? keyOverlapScore(probe.userKey, turn.userKey, 65, 4) : 0;
    return tailBest + headBest + userScore;
  }
  function matchMountedResponsesToTurns(mounted, meta) {
    const m = mounted.length;
    if (m === 0) return [];
    const n = meta.turns.length;
    if (n === 0) {
      return mounted.map((_, idx) => idx + 1);
    }
    const scores = mounted.map(
      (probe) => meta.turns.map((turn) => scoreProbeAgainstTurn(probe, turn))
    );
    const matchedPos = [];
    for (let i = 0; i < m; i++) {
      let best = 0;
      for (let j = 0; j < n; j++) {
        if (scores[i][j] > best) best = scores[i][j];
      }
      if (best >= 50) matchedPos.push(i);
    }
    if (matchedPos.length === 0) {
      const base = Math.max(0, n - m);
      return mounted.map((_, idx) => base + idx + 1);
    }
    const k = matchedPos.length;
    const dp = Array.from({ length: k }, () => new Array(n).fill(-Infinity));
    const parent = Array.from({ length: k }, () => new Array(n).fill(-1));
    for (let idx = 0; idx < k; idx++) {
      const domIdx = matchedPos[idx];
      const expectedJ = Math.max(0, Math.min(n - 1, n - m + domIdx));
      for (let j = 0; j < n; j++) {
        const tieBias = -1e-3 * Math.abs(j - expectedJ);
        const local = scores[domIdx][j] + tieBias;
        if (idx === 0) {
          dp[0][j] = local;
        } else {
          let bestPrevVal = -Infinity;
          let bestPrevJ = 0;
          for (let pj = 0; pj <= j; pj++) {
            const stepBonus = pj < j ? 0.02 : 0;
            const val = dp[idx - 1][pj] + stepBonus;
            if (val > bestPrevVal) {
              bestPrevVal = val;
              bestPrevJ = pj;
            }
          }
          dp[idx][j] = bestPrevVal + local;
          parent[idx][j] = bestPrevJ;
        }
      }
    }
    let endJ = 0;
    for (let j = 1; j < n; j++) {
      if (dp[k - 1][j] > dp[k - 1][endJ]) endJ = j;
    }
    const resolved = new Array(m).fill(null);
    let curJ = endJ;
    for (let idx = k - 1; idx >= 0; idx--) {
      resolved[matchedPos[idx]] = meta.turns[curJ].turnIndex;
      curJ = parent[idx][curJ];
    }
    for (let i = 0; i < m; i++) {
      if (resolved[i] !== null) continue;
      let prev = -1;
      for (let p = i - 1; p >= 0; p--) {
        if (resolved[p] !== null) {
          prev = p;
          break;
        }
      }
      let next = -1;
      for (let q = i + 1; q < m; q++) {
        if (resolved[q] !== null) {
          next = q;
          break;
        }
      }
      if (prev >= 0 && next >= 0) {
        const low = resolved[prev];
        const high = resolved[next];
        resolved[i] = Math.min(high, Math.max(low, low + (i - prev)));
      } else if (prev >= 0) {
        resolved[i] = resolved[prev] + (i - prev);
      } else if (next >= 0) {
        resolved[i] = Math.max(1, resolved[next] - (next - i));
      } else {
        resolved[i] = Math.max(1, n - m + i + 1);
      }
    }
    return resolved.map((v, idx) => v ?? idx + 1);
  }

  // src/ui/turn-resolver.ts
  var metaCache = /* @__PURE__ */ new Map();
  var inFlightKeys2 = /* @__PURE__ */ new Set();
  var failedUntil2 = /* @__PURE__ */ new Map();
  var RETRY_COOLDOWN_MS2 = 4e3;
  function extractCleanResponseText(responseEl) {
    const textRoot = queryOne(responseEl, HOST_SELECTORS.agentResponseText);
    if (textRoot && !isOwnedElement(textRoot)) {
      const raw = (textRoot.textContent || "").trim();
      if (raw) return raw;
    }
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType === 1) {
        const el = node;
        if (isOwnedElement(el) || el.classList.contains("atk-turn-bar")) return;
        for (let i = 0; i < el.childNodes.length; i++) {
          walk(el.childNodes[i]);
        }
      }
    };
    walk(responseEl);
    return parts.join(" ").trim();
  }
  function extractCleanUserText(userEl) {
    const content = userEl.querySelector('[data-testid="user-message-content"]') ?? userEl.querySelector('[data-testid="user-message-bubble"]') ?? userEl;
    return (content.textContent || "").trim();
  }
  function mapPrecedingUserTexts(convView, responses) {
    const out = new Array(responses.length).fill("");
    if (responses.length === 0) return out;
    const userEls = Array.from(
      convView.querySelectorAll('[data-testid="user-input-step"], [data-testid="user-message-bubble"], .user-bubble')
    ).filter((el) => !isOwnedElement(el) && !el.closest(".atk-branch-history"));
    if (userEls.length === 0) return out;
    const filteredUsers = userEls.filter(
      (el) => !userEls.some((other) => other !== el && other.contains(el))
    );
    for (let i = 0; i < responses.length; i++) {
      const resp = responses[i];
      let nearest = null;
      for (let u = 0; u < filteredUsers.length; u++) {
        const candidate = filteredUsers[u];
        if (typeof candidate.compareDocumentPosition === "function") {
          const rel = candidate.compareDocumentPosition(resp);
          if (rel & 4) {
            nearest = candidate;
          }
        }
      }
      if (nearest) {
        out[i] = extractCleanUserText(nearest);
      }
    }
    return out;
  }
  function extractResponseHints(convView, responses, index) {
    const responseEl = responses[index];
    if (!responseEl) {
      return { responseHeadHint: "", responseTailHint: "", userHint: "" };
    }
    const respText = extractCleanResponseText(responseEl);
    const users = mapPrecedingUserTexts(convView, responses);
    return {
      responseHeadHint: respText.slice(0, 180),
      responseTailHint: respText.length > 180 ? respText.slice(-180) : respText,
      userHint: (users[index] || "").slice(0, 180)
    };
  }
  function resolveMountedResponseTurns(ctx, convView, responses) {
    const m = responses.length;
    if (m === 0) return [];
    const respTexts = responses.map((el) => extractCleanResponseText(el));
    const userTexts = mapPrecedingUserTexts(convView, responses);
    const probes = respTexts.map((txt, idx) => {
      const ht = extractHeadTailKey(txt);
      const uht = extractHeadTailKey(userTexts[idx] || "");
      return {
        headKey: ht.head,
        tailKey: ht.tail,
        userKey: uht.head
      };
    });
    const activeId = ctx.host.getActiveConversationId();
    let meta = null;
    if (activeId) {
      const firstKey = probes[0]?.tailKey.slice(-16) || "";
      const lastKey = probes[m - 1]?.tailKey.slice(-16) || "";
      const domSig = `${m}:${firstKey}:${lastKey}:${respTexts[m - 1]?.length ?? 0}`;
      const cached = metaCache.get(activeId);
      if (cached) {
        meta = cached.meta;
      }
      const reqKey = `${activeId}|${domSig}`;
      const needsFetch = !cached || cached.sig !== domSig;
      if (needsFetch && !inFlightKeys2.has(reqKey) && Date.now() >= (failedUntil2.get(reqKey) ?? 0)) {
        inFlightKeys2.add(reqKey);
        void ctx.rpc.call("getConversationTurnsMeta", { conversationId: activeId }).then((res) => {
          inFlightKeys2.delete(reqKey);
          if (res.ok && res.data && Array.isArray(res.data.turns)) {
            failedUntil2.delete(reqKey);
            metaCache.set(activeId, { sig: domSig, meta: res.data });
            if (res.data.totalTurns > 0) {
              ctx.syncAll();
            }
          } else {
            failedUntil2.set(reqKey, Date.now() + RETRY_COOLDOWN_MS2);
          }
        }).catch(() => {
          inFlightKeys2.delete(reqKey);
          failedUntil2.set(reqKey, Date.now() + RETRY_COOLDOWN_MS2);
        });
      }
    }
    const matchedTurns = meta && meta.turns.length > 0 ? matchMountedResponsesToTurns(probes, meta) : responses.map((_, idx) => idx + 1);
    return responses.map((el, idx) => {
      const turnIndex = matchedTurns[idx] ?? idx + 1;
      el.setAttribute("data-atk-resolved-turn", String(turnIndex));
      const respText = respTexts[idx] || "";
      return {
        turnIndex,
        responseHeadHint: respText.slice(0, 180),
        responseTailHint: respText.length > 180 ? respText.slice(-180) : respText,
        userHint: (userTexts[idx] || "").slice(0, 180)
      };
    });
  }
  function resetTurnResolverCache() {
    metaCache.clear();
    inFlightKeys2.clear();
    failedUntil2.clear();
  }

  // src/ui/features/turn-bookmarks.ts
  var BM_BTN_CLASS = "atk-bookmark-btn";
  var BM_PILL_CLASS = "atk-bookmark-summary-btn";
  function extractTurnExcerpt(responseEl) {
    const textRoot = queryOne(responseEl, HOST_SELECTORS.agentResponseText) ?? responseEl;
    return (textRoot.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
  }
  function scrollToTurn(doc, convView, turnIndex) {
    const responses = queryAll(convView, HOST_SELECTORS.agentResponse);
    const target = responses.find((el) => Number(el.getAttribute("data-atk-resolved-turn")) === turnIndex) ?? responses[turnIndex - 1];
    if (!isHtmlElement(target)) return;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    target.classList.remove("atk-turn-flash");
    void target.offsetWidth;
    target.classList.add("atk-turn-flash");
    setTimeout(() => target.classList.remove("atk-turn-flash"), 1400);
    void doc;
  }
  async function handleBookmarkToggle(ctx, btn, responseEl, turnIndex, askLabel) {
    const activeId = ctx.host.getActiveConversationId();
    if (!activeId) return;
    const strings = ctx.getStrings();
    let label;
    if (askLabel) {
      const existing = (ctx.getState().bookmarks[activeId] ?? []).find(
        (b) => b.turnIndex === turnIndex
      );
      const entered = await ctx.popovers.openPrompt({
        anchorEl: btn,
        title: strings.bookmarkCustomTitle,
        placeholder: strings.bookmarkCustomPlaceholder,
        initialValue: existing?.label,
        confirmLabel: strings.confirm,
        cancelLabel: strings.cancel
      });
      if (!entered) return;
      label = entered;
    }
    const res = await ctx.rpc.call("toggleBookmark", {
      conversationId: activeId,
      turnIndex,
      label,
      excerpt: extractTurnExcerpt(responseEl)
    });
    if (res.state) ctx.applyState(res.state);
  }
  function openBookmarksDropdown(ctx, anchorEl, activeId, bookmarks) {
    const strings = ctx.getStrings();
    ctx.popovers.openCustom(anchorEl, (close) => {
      const wrap = ctx.doc.createElement("div");
      wrap.className = "atk-bm-list";
      if (bookmarks.length === 0) {
        const empty = ctx.doc.createElement("div");
        empty.className = "atk-popover-desc";
        empty.textContent = strings.bookmarkEmpty;
        wrap.appendChild(empty);
        return wrap;
      }
      for (const bm of bookmarks) {
        const row = ctx.doc.createElement("div");
        row.className = "atk-bm-item";
        const info = ctx.doc.createElement("div");
        info.className = "atk-bm-info";
        const lbl = ctx.doc.createElement("div");
        lbl.className = "atk-bm-label";
        lbl.textContent = `#${bm.turnIndex} \xB7 ${bm.label}`;
        const exc = ctx.doc.createElement("div");
        exc.className = "atk-bm-excerpt";
        exc.textContent = bm.excerpt || `Turn #${bm.turnIndex}`;
        info.append(lbl, exc);
        const actions = ctx.doc.createElement("div");
        actions.className = "atk-bm-actions";
        const jumpBtn = ctx.doc.createElement("button");
        jumpBtn.type = "button";
        jumpBtn.className = "atk-btn";
        jumpBtn.textContent = strings.bookmarkJump;
        jumpBtn.addEventListener("click", () => {
          close();
          const liveConvView = findPrimaryConversationView(ctx.doc);
          if (liveConvView) {
            scrollToTurn(ctx.doc, liveConvView, bm.turnIndex);
          }
        });
        const forkBtn = ctx.doc.createElement("button");
        forkBtn.type = "button";
        forkBtn.className = "atk-btn atk-btn-primary";
        forkBtn.textContent = strings.bookmarkFork;
        forkBtn.addEventListener("click", async () => {
          close();
          const conv = ctx.host.readConversations(strings.untitled).find((c) => c.id === activeId);
          const res = await ctx.rpc.call(
            "forkAtTurn",
            {
              sourceConversationId: activeId,
              turnIndex: bm.turnIndex,
              sourceTitleHint: conv?.title,
              projectIdHint: conv?.projectId
            }
          );
          if (res.state) ctx.applyState(res.state);
          if (!res.ok || !res.data?.conversationId) {
            ctx.toast.show(strings.forkFailed(res.error || "Unknown error"), "error");
            return;
          }
          ctx.toast.show(strings.forkSuccess(res.data.title, res.data.forkTurnIndex), "success");
          if (ctx.getState().settings.navigateAfterFork) {
            const targetId = res.data.conversationId;
            const navigated = ctx.host.navigateToConversation(targetId);
            if (!navigated) {
              setTimeout(() => {
                if (ctx.host.getActiveConversationId() !== targetId) {
                  ctx.host.navigateToConversation(targetId);
                }
              }, 250);
            }
          }
        });
        const removeBtn = ctx.doc.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "atk-btn atk-btn-ghost";
        removeBtn.setAttribute("data-atk-bm-remove", String(bm.turnIndex));
        removeBtn.textContent = strings.bookmarkRemoveBtn;
        removeBtn.addEventListener("click", async () => {
          close();
          const res = await ctx.rpc.call("toggleBookmark", {
            conversationId: activeId,
            turnIndex: bm.turnIndex
          });
          if (res.state) ctx.applyState(res.state);
        });
        actions.append(jumpBtn, forkBtn, removeBtn);
        row.append(info, actions);
        wrap.appendChild(row);
      }
      return wrap;
    });
  }
  var turnBookmarksFeature = {
    id: "turnBookmarks",
    sync(ctx) {
      const convView = findPrimaryConversationView(ctx.doc);
      if (!convView) return;
      const activeId = ctx.host.getActiveConversationId();
      const bookmarks = activeId ? ctx.getState().bookmarks[activeId] ?? [] : [];
      const bookmarkedTurns = new Map(bookmarks.map((b) => [b.turnIndex, b]));
      const strings = ctx.getStrings();
      const responses = queryAll(convView, HOST_SELECTORS.agentResponse);
      const resolvedTurns = resolveMountedResponseTurns(ctx, convView, responses);
      for (let i = 0; i < responses.length; i++) {
        const responseEl = responses[i];
        const turnIndex = resolvedTurns[i]?.turnIndex ?? i + 1;
        const isLast = i === responses.length - 1;
        const streaming = isAgentResponseStreaming(responseEl, isLast, convView, ctx.doc);
        const existingBtn = responseEl.querySelector(`.${BM_BTN_CLASS}`);
        if (streaming) {
          existingBtn?.remove();
          pruneEmptyTurnActionBar(responseEl);
          continue;
        }
        const bar = ensureTurnActionBar(ctx.doc, responseEl);
        let btn = bar.querySelector(`.${BM_BTN_CLASS}`);
        if (!btn) {
          btn = markOwned(ctx.doc.createElement("button"));
          btn.type = "button";
          btn.className = `atk-action-btn ${BM_BTN_CLASS}`;
          btn.addEventListener("click", (evt) => {
            evt.stopPropagation();
            const t = Number(btn?.getAttribute("data-atk-turn") || "1");
            const liveResponse = btn?.closest(HOST_SELECTORS.agentResponse.primary) ?? btn?.closest(".atk-turn-bar")?.parentElement ?? responseEl;
            void handleBookmarkToggle(ctx, btn, liveResponse, t, evt.shiftKey);
          });
          bar.appendChild(btn);
        }
        const bm = bookmarkedTurns.get(turnIndex);
        const isSaved = Boolean(bm);
        const tip = isSaved && bm ? `${bm.label} \xB7 ${strings.bookmarkRemove}` : strings.bookmarkTooltip;
        btn.setAttribute("data-atk-turn", String(turnIndex));
        btn.classList.toggle("is-active", isSaved);
        btn.setAttribute("aria-pressed", String(isSaved));
        btn.setAttribute("data-atk-tip", tip);
        btn.setAttribute("data-atk-tip-kbd", "Shift");
        btn.setAttribute("data-atk-tip-sub", strings.bookmarkTipSub);
        btn.setAttribute("aria-label", `${tip} (${strings.bookmarkTipSub})`);
        btn.removeAttribute("title");
        const curKind = btn.getAttribute("data-atk-icon");
        const wantKind = isSaved ? "bookmarkFilled" : "bookmark";
        if (curKind !== wantKind) {
          btn.replaceChildren(createIcon(ctx.doc, wantKind, 13));
          btn.setAttribute("data-atk-icon", wantKind);
        }
      }
      if (bookmarks.length === 0) {
        convView.querySelector(`.${BM_PILL_CLASS}`)?.remove();
        pruneEmptyTopStrip(convView);
        return;
      }
      const strip = ensureTopStrip(ctx.doc, convView);
      const rightSlot = strip.querySelector(".atk-top-strip-right");
      if (!rightSlot) return;
      let pill = rightSlot.querySelector(`.${BM_PILL_CLASS}`);
      if (!pill) {
        pill = markOwned(ctx.doc.createElement("button"));
        pill.type = "button";
        pill.className = BM_PILL_CLASS;
        pill.append(createIcon(ctx.doc, "bookmarkFilled", 12), ctx.doc.createElement("span"));
        pill.addEventListener("click", (evt) => {
          evt.stopPropagation();
          const curId = ctx.host.getActiveConversationId();
          const curList = curId ? ctx.getState().bookmarks[curId] ?? [] : [];
          openBookmarksDropdown(ctx, pill, curId, curList);
        });
        rightSlot.appendChild(pill);
      }
      const labelEl = pill.querySelector("span");
      const wantText = strings.bookmarkPill(bookmarks.length);
      if (labelEl && labelEl.textContent !== wantText) {
        labelEl.textContent = wantText;
      }
    },
    unmount(ctx) {
      for (const pill of ctx.doc.querySelectorAll(`.${BM_PILL_CLASS}`)) {
        const convView = pill.closest(".atk-top-strip")?.parentElement;
        pill.remove();
        if (convView) pruneEmptyTopStrip(convView);
      }
      for (const btn of ctx.doc.querySelectorAll(`.${BM_BTN_CLASS}`)) {
        const responseEl = btn.closest(".atk-turn-bar")?.parentElement;
        btn.remove();
        if (responseEl) pruneEmptyTurnActionBar(responseEl);
      }
    }
  };

  // src/ui/features/turn-fork.ts
  var FORK_BTN_CLASS = "atk-turn-fork-btn";
  var FORK_TRACK_CLASS = "atk-fork-track";
  var HOVER_ATTR = "data-atk-fork-hover";
  function setBarForkHover(bar, active) {
    if (active) {
      bar.setAttribute(HOVER_ATTR, "1");
    } else {
      bar.removeAttribute(HOVER_ATTR);
    }
  }
  function ensureForkTrack(doc, bar) {
    let track = findDirectChildByClass(bar, FORK_TRACK_CLASS);
    if (!track) {
      track = markOwned(doc.createElement("div"));
      track.className = FORK_TRACK_CLASS;
      track.setAttribute("aria-hidden", "true");
      const pill = doc.createElement("span");
      pill.className = "atk-fork-track-pill";
      pill.appendChild(createIcon(doc, "splitElbow", 12));
      const labelEl = doc.createElement("span");
      labelEl.className = "atk-fork-track-label";
      pill.appendChild(labelEl);
      const line = doc.createElement("span");
      line.className = "atk-fork-track-line";
      track.append(pill, line);
      bar.prepend(track);
    }
    return track;
  }
  async function performFork(ctx, btn, turnIndex, hints, askCustomTitle) {
    const activeId = ctx.host.getActiveConversationId();
    if (!activeId) return;
    const strings = ctx.getStrings();
    const convList = ctx.host.readConversations(strings.untitled);
    const current = convList.find((c) => c.id === activeId);
    let customTitle;
    if (askCustomTitle) {
      const entered = await ctx.popovers.openPrompt({
        anchorEl: btn,
        title: strings.customForkTitle,
        placeholder: strings.customForkPlaceholder,
        confirmLabel: strings.confirm,
        cancelLabel: strings.cancel
      });
      if (!entered) return;
      customTitle = entered;
    }
    btn.disabled = true;
    try {
      const res = await ctx.rpc.call(
        "forkAtTurn",
        {
          sourceConversationId: activeId,
          turnIndex,
          responseHeadHint: hints.responseHeadHint || void 0,
          responseTailHint: hints.responseTailHint || void 0,
          userHint: hints.userHint || void 0,
          customTitle,
          sourceTitleHint: current?.title,
          projectIdHint: current?.projectId
        }
      );
      if (res.state) ctx.applyState(res.state);
      if (!res.ok || !res.data?.conversationId) {
        ctx.toast.show(strings.forkFailed(res.error || "Unknown error"), "error");
        return;
      }
      ctx.toast.show(strings.forkSuccess(res.data.title, res.data.forkTurnIndex), "success");
      if (ctx.getState().settings.navigateAfterFork) {
        const targetId = res.data.conversationId;
        const navigated = ctx.host.navigateToConversation(targetId);
        if (!navigated) {
          setTimeout(() => {
            if (ctx.host.getActiveConversationId() !== targetId) {
              ctx.host.navigateToConversation(targetId);
            }
          }, 250);
        }
      }
    } finally {
      btn.disabled = false;
    }
  }
  var turnForkFeature = {
    id: "turnFork",
    sync(ctx) {
      const convView = findPrimaryConversationView(ctx.doc);
      if (!convView) return;
      const responses = queryAll(convView, HOST_SELECTORS.agentResponse);
      const resolvedTurns = resolveMountedResponseTurns(ctx, convView, responses);
      const strings = ctx.getStrings();
      const showHoverGuide = ctx.getState().settings.showHoverCutLine;
      for (let i = 0; i < responses.length; i++) {
        const responseEl = responses[i];
        const turnIndex = resolvedTurns[i]?.turnIndex ?? i + 1;
        const isLast = i === responses.length - 1;
        const streaming = isAgentResponseStreaming(responseEl, isLast, convView, ctx.doc);
        const existingBtn = responseEl.querySelector(`.${FORK_BTN_CLASS}`);
        if (streaming) {
          const parentBar = existingBtn?.closest(".atk-turn-bar");
          existingBtn?.remove();
          if (parentBar) {
            findDirectChildByClass(parentBar, FORK_TRACK_CLASS)?.remove();
            setBarForkHover(parentBar, false);
          }
          pruneEmptyTurnActionBar(responseEl);
          continue;
        }
        const bar = ensureTurnActionBar(ctx.doc, responseEl);
        const track = ensureForkTrack(ctx.doc, bar);
        let btn = findDirectChildByClass(bar, FORK_BTN_CLASS);
        if (!btn) {
          btn = markOwned(ctx.doc.createElement("button"));
          btn.type = "button";
          btn.className = `atk-action-btn ${FORK_BTN_CLASS}`;
          const icon = createIcon(ctx.doc, "fork", 13);
          const label = ctx.doc.createElement("span");
          label.className = "atk-fork-btn-label";
          btn.append(icon, label);
          btn.addEventListener("mouseenter", () => {
            if (ctx.getState().settings.showHoverCutLine) {
              setBarForkHover(bar, true);
            }
          });
          btn.addEventListener("mouseleave", () => setBarForkHover(bar, false));
          btn.addEventListener("focus", () => {
            if (ctx.getState().settings.showHoverCutLine) {
              setBarForkHover(bar, true);
            }
          });
          btn.addEventListener("blur", () => setBarForkHover(bar, false));
          btn.addEventListener("click", (evt) => {
            evt.stopPropagation();
            const t = Number(btn?.getAttribute("data-atk-turn") || "1");
            const liveConv = findPrimaryConversationView(ctx.doc);
            const liveResponses = liveConv ? queryAll(liveConv, HOST_SELECTORS.agentResponse) : [];
            const liveRespEl = btn?.closest(HOST_SELECTORS.agentResponse.primary) ?? btn?.closest(".atk-turn-bar")?.parentElement ?? null;
            const liveIdx = liveRespEl ? liveResponses.indexOf(liveRespEl) : -1;
            const hints = liveConv && liveIdx >= 0 ? extractResponseHints(liveConv, liveResponses, liveIdx) : { responseHeadHint: "", responseTailHint: "", userHint: "" };
            void performFork(ctx, btn, t, hints, evt.shiftKey);
          });
        }
        if (bar.firstElementChild !== track) {
          bar.prepend(track);
        }
        if (track.nextElementSibling !== btn) {
          track.after(btn);
        }
        const trackLabel = track.querySelector(".atk-fork-track-label");
        const wantTrackHint = strings.forkTrackHint(turnIndex);
        if (trackLabel && trackLabel.textContent !== wantTrackHint) {
          trackLabel.textContent = wantTrackHint;
        }
        const tip = strings.forkTip(turnIndex);
        btn.setAttribute("data-atk-turn", String(turnIndex));
        btn.setAttribute("data-atk-tip", tip);
        btn.setAttribute("data-atk-tip-kbd", "Shift");
        btn.setAttribute("data-atk-tip-sub", strings.forkTipSub);
        btn.setAttribute("aria-label", `${tip} (${strings.forkTipSub})`);
        btn.removeAttribute("title");
        const labelSpan = btn.querySelector(".atk-fork-btn-label");
        if (labelSpan && labelSpan.textContent !== strings.forkBtn) {
          labelSpan.textContent = strings.forkBtn;
        }
        if (!showHoverGuide) {
          setBarForkHover(bar, false);
        }
      }
    },
    unmount(ctx) {
      for (const bar of ctx.doc.querySelectorAll(`[${HOVER_ATTR}]`)) {
        bar.removeAttribute(HOVER_ATTR);
      }
      for (const track of ctx.doc.querySelectorAll(`.${FORK_TRACK_CLASS}`)) {
        track.remove();
      }
      for (const btn of ctx.doc.querySelectorAll(`.${FORK_BTN_CLASS}`)) {
        const responseEl = btn.closest(".atk-turn-bar")?.parentElement;
        btn.remove();
        if (responseEl) pruneEmptyTurnActionBar(responseEl);
      }
      resetTurnResolverCache();
    }
  };

  // src/ui/i18n.ts
  var ZH_STRINGS = {
    forkBtn: "\u5206\u53C9",
    forkTip: () => "\u4ECE\u6B64\u5904\u521B\u5EFA\u5206\u652F",
    forkTipSub: "+ \u70B9\u51FB\u81EA\u5B9A\u4E49\u540D\u79F0",
    forkTrackHint: () => "\u4FDD\u7559\u6B64\u524D\u4E0A\u4E0B\u6587 \xB7 \u5728\u6B64\u5206\u53C9",
    forking: "\u6B63\u5728\u5206\u53C9...",
    forkSuccess: (title) => `\u5DF2\u521B\u5EFA\u5206\u652F\u300C${title}\u300D`,
    forkFailed: (err) => `\u5206\u53C9\u5931\u8D25\uFF1A${err}`,
    customForkTitle: "\u521B\u5EFA\u5206\u652F\uFF08\u81EA\u5B9A\u4E49\u540D\u79F0\uFF09",
    customForkPlaceholder: "\u8F93\u5165\u65B0\u5206\u652F\u540D\u79F0...",
    confirm: "\u786E\u5B9A",
    cancel: "\u53D6\u6D88",
    bookmarkAdd: "\u6536\u85CF\u672C\u8F6E",
    bookmarkRemove: "\u53D6\u6D88\u6536\u85CF",
    bookmarkTooltip: "\u6536\u85CF\u6B64\u56DE\u590D",
    bookmarkTipSub: "+ \u70B9\u51FB\u6DFB\u52A0\u5907\u6CE8",
    bookmarkCustomTitle: "\u7F16\u8F91\u8F6E\u6B21\u4E66\u7B7E\u5907\u6CE8",
    bookmarkCustomPlaceholder: "\u4F8B\u5982\uFF1A\u65B9\u6848\u5B9A\u7A3F / \u6027\u80FD\u57FA\u51C6...",
    bookmarkPill: (count) => `${count} \u5904\u4E66\u7B7E`,
    bookmarkJump: "\u5B9A\u4F4D",
    bookmarkFork: "\u5206\u53C9",
    bookmarkRemoveBtn: "\u79FB\u9664",
    bookmarkEmpty: "\u6682\u65E0\u4E66\u7B7E",
    breadcrumbRoot: "\u4E3B\u7EBF",
    breadcrumbParentPrefix: "\u7236\u5BF9\u8BDD",
    branchCountTitle: (count) => `\u5305\u542B ${count} \u4E2A\u5206\u652F`,
    runningDescendantTitle: "\u6298\u53E0\u7684\u5B50\u5206\u652F\u6B63\u5728\u8FD0\u884C",
    rename: "\u91CD\u547D\u540D",
    moreActions: "\u5206\u652F\u64CD\u4F5C",
    renameTitle: "\u91CD\u547D\u540D\u5206\u652F",
    renamePlaceholder: "\u8F93\u5165\u65B0\u7684\u4F1A\u8BDD\u6807\u9898...",
    renameFailed: (err) => `\u91CD\u547D\u540D\u5931\u8D25\uFF1A${err}`,
    detach: "\u8131\u79BB\u7236\u8282\u70B9",
    detachedToast: "\u5DF2\u8131\u79BB\u7236\u8282\u70B9\u6210\u4E3A\u72EC\u7ACB\u5BF9\u8BDD",
    archiveBranch: "\u5F52\u6863\u6B64\u5206\u652F",
    archiveChildren: "\u5F52\u6863\u5168\u90E8\u5B50\u5206\u652F",
    archiveConfirmTitle: "\u786E\u8BA4\u5F52\u6863\u5206\u652F",
    archiveConfirmBody: (count) => `\u5C06\u5F52\u6863\u8FD9 ${count} \u4E2A\u5B50\u5206\u652F\u4F1A\u8BDD\uFF08\u53EF\u5728\u5386\u53F2\u4E2D\u6062\u590D\uFF09\uFF0C\u4E3B\u5BF9\u8BDD\u4FDD\u6301\u4E0D\u53D8\u3002`,
    archivedToast: (count) => `\u5DF2\u5F52\u6863 ${count} \u4E2A\u5206\u652F`,
    archiveFailed: (err) => `\u5F52\u6863\u5206\u652F\u5931\u8D25\uFF1A${err}`,
    deleteBranch: "\u5220\u9664\u6B64\u5206\u652F",
    deleteConfirmTitle: "\u786E\u8BA4\u6C38\u4E45\u5220\u9664\u5206\u652F",
    deleteConfirmBody: (title, childCount) => childCount > 0 ? `\u5C06\u6C38\u4E45\u5220\u9664\u5206\u652F\u300C${title}\u300D\uFF08\u4E0D\u53EF\u6062\u590D\uFF09\u3002\u5176\u4E0B ${childCount} \u4E2A\u5B50\u5206\u652F\u5C06\u81EA\u52A8\u4FDD\u7559\u5E76\u4E0A\u79FB\uFF0C\u7236\u5BF9\u8BDD\u4E0D\u53D7\u5F71\u54CD\u3002` : `\u5C06\u6C38\u4E45\u5220\u9664\u5206\u652F\u300C${title}\u300D\uFF08\u4E0D\u53EF\u6062\u590D\uFF09\uFF0C\u7236\u5BF9\u8BDD\u4FDD\u6301\u4E0D\u53D8\u3002`,
    deletedToast: (title) => `\u5DF2\u5220\u9664\u5206\u652F\u300C${title}\u300D`,
    deleteFailed: (err) => `\u5220\u9664\u5206\u652F\u5931\u8D25\uFF1A${err}`,
    expandAll: "\u5C55\u5F00\u5168\u90E8\u5206\u652F",
    collapseAll: "\u6536\u8D77\u5168\u90E8\u5206\u652F",
    historyBanner: (parentTitle) => `\u7EE7\u627F\u81EA\u300C${parentTitle}\u300D\u7684\u5386\u53F2\u5BF9\u8BDD`,
    historyPendingHint: "\u9996\u6761\u6D88\u606F\u81EA\u52A8\u6CE8\u5165\u4E0A\u4E0B\u6587",
    historyOpenSource: "\u539F\u5BF9\u8BDD",
    historyCollapse: "\u6536\u8D77\u5386\u53F2",
    historyExpand: "\u5C55\u5F00\u5386\u53F2",
    historyDivider: (parentTitle) => `\u5206\u53C9\u81EA\u300C${parentTitle}\u300D\xB7 \u4EE5\u4E0B\u4E3A\u672C\u5206\u652F\u65B0\u5BF9\u8BDD`,
    historySegmentFrom: (title) => `\u7EE7\u627F\u81EA\u300C${title}\u300D`,
    historyToolsUsed: (count, preview) => `\u8C03\u7528\u4E86 ${count} \u4E2A\u5DE5\u5177\uFF1A${preview}`,
    historyLoadEarlier: "\u5411\u4E0A\u6EDA\u52A8\u6216\u70B9\u51FB\u52A0\u8F7D\u66F4\u65E9\u5386\u53F2",
    historyLoadAll: "\u5168\u90E8\u52A0\u8F7D",
    historyEmptyNotice: "\u6682\u65E0\u53EF\u56DE\u653E\u7684\u5386\u53F2\u8F6E\u6B21\uFF0C\u53D1\u9001\u6D88\u606F\u5373\u53EF\u5728\u672C\u5206\u652F\u7EE7\u7EED\u5BF9\u8BDD\u3002",
    copyCode: "\u590D\u5236",
    copiedCode: "\u5DF2\u590D\u5236",
    copiedPathToast: "\u5DF2\u590D\u5236\u8DEF\u5F84\u5230\u526A\u8D34\u677F",
    untitled: "\u672A\u547D\u540D\u4F1A\u8BDD"
  };
  var EN_STRINGS = {
    forkBtn: "Fork",
    forkTip: () => "Fork branch from here",
    forkTipSub: "+ Click to name branch",
    forkTrackHint: () => "Keep prior context \xB7 Fork here",
    forking: "Forking...",
    forkSuccess: (title) => `Forked branch "${title}"`,
    forkFailed: (err) => `Fork failed: ${err}`,
    customForkTitle: "Fork Branch (Custom Title)",
    customForkPlaceholder: "Enter branch title...",
    confirm: "Confirm",
    cancel: "Cancel",
    bookmarkAdd: "Bookmark",
    bookmarkRemove: "Remove bookmark",
    bookmarkTooltip: "Bookmark reply",
    bookmarkTipSub: "+ Click to label",
    bookmarkCustomTitle: "Bookmark Label",
    bookmarkCustomPlaceholder: "e.g., Final design / Benchmark...",
    bookmarkPill: (count) => `${count} bookmark${count > 1 ? "s" : ""}`,
    bookmarkJump: "Jump",
    bookmarkFork: "Fork",
    bookmarkRemoveBtn: "Remove",
    bookmarkEmpty: "No bookmarks yet",
    breadcrumbRoot: "Root",
    breadcrumbParentPrefix: "Parent",
    branchCountTitle: (count) => `${count} nested branch(es)`,
    runningDescendantTitle: "A collapsed child branch is running",
    rename: "Rename",
    moreActions: "Branch actions",
    renameTitle: "Rename Branch",
    renamePlaceholder: "Enter conversation title...",
    renameFailed: (err) => `Rename failed: ${err}`,
    detach: "Detach from parent",
    detachedToast: "Detached into standalone conversation",
    archiveBranch: "Archive branch",
    archiveChildren: "Archive all child branches",
    archiveConfirmTitle: "Archive Child Branches",
    archiveConfirmBody: (count) => `Archive ${count} descendant branch(es)? Parent thread stays untouched.`,
    archivedToast: (count) => `Archived ${count} branch(es)`,
    archiveFailed: (err) => `Failed to archive branch: ${err}`,
    deleteBranch: "Delete branch",
    deleteConfirmTitle: "Delete Branch Permanently",
    deleteConfirmBody: (title, childCount) => childCount > 0 ? `Permanently delete branch "${title}"? This cannot be undone. Its ${childCount} child branch(es) will be preserved and re-parented; the parent thread stays untouched.` : `Permanently delete branch "${title}"? This cannot be undone. Parent thread stays untouched.`,
    deletedToast: (title) => `Deleted branch "${title}"`,
    deleteFailed: (err) => `Failed to delete branch: ${err}`,
    expandAll: "Expand all branches",
    collapseAll: "Collapse all branches",
    historyBanner: (parentTitle) => `Inherited history from "${parentTitle}"`,
    historyPendingHint: "Context injects on first message",
    historyOpenSource: "Source",
    historyCollapse: "Collapse",
    historyExpand: "Expand",
    historyDivider: (parentTitle) => `Forked from "${parentTitle}" \xB7 New branch messages below`,
    historySegmentFrom: (title) => `From "${title}"`,
    historyToolsUsed: (count, preview) => `Used ${count} tool${count > 1 ? "s" : ""}: ${preview}`,
    historyLoadEarlier: "Scroll up or click to load earlier history",
    historyLoadAll: "Load all",
    historyEmptyNotice: "No prior transcript turns available to preview; send a message to continue in this branch.",
    copyCode: "Copy",
    copiedCode: "Copied",
    copiedPathToast: "Path copied to clipboard",
    untitled: "Untitled"
  };
  function resolveUiLocale(settingLang, doc) {
    if (settingLang === "zh-CN") return "zh-CN";
    if (settingLang === "en") return "en";
    const prismLang = (doc.documentElement.getAttribute("data-ag-cs-lang") || "").trim();
    const raw = (prismLang && prismLang.toLowerCase() !== "auto" ? prismLang : "") || doc.documentElement.lang || (typeof navigator !== "undefined" ? navigator.language : "") || "en";
    return raw.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }
  function getStrings(locale) {
    return locale === "zh-CN" ? ZH_STRINGS : EN_STRINGS;
  }

  // src/ui/rpc-client.ts
  function createRpcClient(win) {
    const pending = /* @__PURE__ */ new Map();
    let seq = 1;
    let customTransport = null;
    const w = win;
    w.__agyThreadKitResolveRpc = (id, response) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(response);
    };
    async function call(action, params = {}) {
      if (customTransport) {
        return await customTransport(action, params);
      }
      const bridge = w.__agyThreadKitCall;
      if (typeof bridge !== "function") {
        return { ok: false, error: "Thread Kit daemon bridge is not connected" };
      }
      const id = `atk-${Date.now().toString(36)}-${seq++}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: `RPC timeout (${action})` });
        }, 15e3);
        pending.set(id, {
          resolve,
          timer
        });
        try {
          ;
          bridge(JSON.stringify({ id, action, params }));
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          resolve({
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      });
    }
    function setTransport(transport) {
      customTransport = transport;
    }
    function destroy() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ ok: false, error: "RPC client destroyed" });
      }
      pending.clear();
      delete w.__agyThreadKitResolveRpc;
    }
    return { call, setTransport, destroy };
  }

  // src/ui/styles.css
  var styles_default = `/* Antigravity Thread Kit \u2014 \u8F7B\u91CF\u8DE8\u7AEF\u539F\u751F\u53D8\u91CF\u6837\u5F0F\uFF08\u524D\u7F00 .atk-* \u5B8C\u5168\u9694\u79BB\uFF09 */

:root {
  --atk-tree-line: color-mix(in srgb, var(--foreground, #94a3b8) 14%, transparent);
}

.atk-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}

/* \u2500\u2500 0. \u5168\u5C40 Portal \u60AC\u6D6E\u63D0\u793A\uFF08\u7EDD\u4E0D\u88AB\u6EDA\u52A8\u5BB9\u5668\u88C1\u5207\uFF0C\u652F\u6301\u952E\u5E3D\u63D0\u793A\u4E0E obsidian-prism \u53D8\u91CF\u81EA\u9002\u5E94\uFF09 \u2500\u2500 */
.atk-tooltip {
  --atk-tip-bg: var(--ag-cs-popover-bg, color-mix(in srgb, var(--card, #181c24) 95%, var(--background, #0f1116)));
  --atk-tip-border: var(--ag-cs-border-2, color-mix(in srgb, var(--border, rgba(148, 163, 184, 0.24)) 130%, transparent));
  position: fixed;
  pointer-events: none;
  z-index: 2147483642;
  max-width: 260px;
  padding: 6px 10px;
  border-radius: var(--ag-cs-r-md, 9px);
  background: var(--atk-tip-bg);
  color: var(--foreground, #eef2f7);
  border: 1px solid var(--atk-tip-border);
  box-shadow: var(
    --ag-cs-surface-sh,
    0 10px 26px color-mix(in srgb, #000000 22%, transparent),
    0 1px 2px color-mix(in srgb, #000000 12%, transparent)
  );
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 11.5px;
  line-height: 1.35;
  display: flex;
  flex-direction: column;
  gap: 3px;
  animation: atk-tip-in 120ms cubic-bezier(0.22, 1, 0.36, 1);
  transform-origin: center bottom;
}

html[data-ag-cs-style]:not([data-ag-cs-perf-mode="performance"]):not([data-ag-cs-motion="off"]) .atk-tooltip {
  backdrop-filter: blur(14px) saturate(135%);
}

.atk-tooltip[data-side="bottom"] {
  transform-origin: center top;
}

@keyframes atk-tip-in {
  from {
    opacity: 0;
    transform: translateY(3px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

.atk-tooltip-main {
  font-weight: 500;
  white-space: nowrap;
}

.atk-tooltip-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: var(--muted-foreground, #94a3b8);
  white-space: nowrap;
}

.atk-tooltip kbd.atk-kbd,
html[data-ag-cs-style] .atk-tooltip kbd.atk-kbd {
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  min-width: auto !important;
  height: 16px !important;
  padding: 0 5px !important;
  border-radius: 4px !important;
  border: 1px solid var(--ag-cs-border-2, color-mix(in srgb, var(--foreground, #e5e7eb) 18%, transparent)) !important;
  border-bottom-width: 1.5px !important;
  background: var(--ag-cs-pill-bg, color-mix(in srgb, var(--foreground, #e5e7eb) 7%, transparent)) !important;
  color: var(--foreground, #eef2f7) !important;
  box-shadow: none !important;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif) !important;
  font-size: 10px !important;
  font-weight: 600 !important;
  line-height: 1 !important;
  letter-spacing: 0.01em !important;
}

.atk-tooltip-arrow {
  position: absolute;
  width: 7px;
  height: 7px;
  background: var(--atk-tip-bg);
  border-right: 1px solid var(--atk-tip-border);
  border-bottom: 1px solid var(--atk-tip-border);
  transform: translateX(-50%) rotate(45deg);
  pointer-events: none;
}

.atk-tooltip[data-side="top"] .atk-tooltip-arrow {
  bottom: -4px;
}

.atk-tooltip[data-side="bottom"] .atk-tooltip-arrow {
  top: -4px;
  transform: translateX(-50%) rotate(225deg);
}

/* \u2500\u2500 1. \u6BCF\u8F6E AI \u56DE\u590D\u672B\u5C3E\u64CD\u4F5C\u680F & \u96F6\u4F4D\u79FB\u5206\u53C9\u60AC\u505C\u9884\u89C8 \u2500\u2500 */
.atk-turn-bar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: nowrap;
  gap: 6px;
  min-height: 26px;
  margin-top: 4px;
  padding: 2px 2px 1px;
  opacity: 0.56;
  transition: opacity 150ms ease;
}

[data-testid="agent-response"]:hover > .atk-turn-bar,
[data-testid="agent-response"]:focus-within > .atk-turn-bar,
.atk-turn-bar:hover,
.atk-turn-bar:focus-within,
.atk-turn-bar[data-atk-fork-hover="1"],
[data-testid="agent-response"]:last-of-type > .atk-turn-bar {
  opacity: 1;
}

/* \u540C\u6392\u5DE6\u4FA7\u7A7A\u767D\u8F68\u9053\u6ED1\u5165\u7EE7\u627F\u8F6E\u6B21\u4E0E\u5206\u652F\u5207\u70B9\u6307\u793A\uFF0C\u7EDD\u5BF9\u96F6\u5782\u76F4\u4F4D\u79FB */
.atk-fork-track {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow: hidden;
  opacity: 0;
  transform: translateX(-4px);
  pointer-events: none;
  transition:
    opacity 150ms ease,
    transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.atk-turn-bar[data-atk-fork-hover="1"] > .atk-fork-track {
  opacity: 1;
  transform: translateX(0);
}

.atk-fork-track-pill {
  flex: 0 1 auto;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 8px 0 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--primary, #4f7df3) 22%, transparent);
  background: color-mix(in srgb, var(--primary, #4f7df3) 8%, transparent);
  color: color-mix(in srgb, var(--primary, #6b93ff) 86%, var(--foreground, #eef2f7));
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
}

.atk-fork-track-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-fork-track-line {
  flex: 1 1 0;
  min-width: 0;
  height: 1px;
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--primary, #4f7df3) 24%, transparent),
    color-mix(in srgb, var(--primary, #4f7df3) 56%, transparent)
  );
}

.atk-action-btn {
  appearance: none;
  flex-shrink: 0;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground, #8e95a2);
  height: 24px;
  padding: 0 8px;
  border-radius: var(--ag-cs-r-sm, 7px);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  transition:
    background-color 120ms ease,
    color 120ms ease,
    border-color 120ms ease,
    box-shadow 120ms ease;
}

.atk-action-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  color: var(--foreground, #f3f4f6);
}

.atk-turn-fork-btn:hover,
.atk-turn-fork-btn:focus-visible {
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 13%, transparent);
  border-color: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 32%, transparent);
  color: var(--ag-cs-accent, var(--primary, #6b93ff));
  box-shadow: 0 1px 6px color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 14%, transparent);
}

.atk-action-btn:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--primary, #4f7df3) 55%, transparent);
  outline-offset: 1px;
}

.atk-action-btn.is-active {
  color: var(--primary, #4f7df3);
  background: color-mix(in srgb, var(--primary, #4f7df3) 12%, transparent);
}

.atk-action-btn:disabled {
  opacity: 0.5;
  cursor: progress;
}

.atk-turn-flash {
  animation: atk-turn-highlight 1.3s ease-out;
}

@keyframes atk-turn-highlight {
  0% {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary, #4f7df3) 65%, transparent);
    border-radius: 10px;
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
    border-radius: 10px;
  }
}

/* \u2500\u2500 2. \u5BF9\u8BDD\u9876\u680F\u5171\u4EAB\u6761\uFF1A\u5206\u652F\u9762\u5305\u5C51 + \u4E66\u7B7E\u5FEB\u8DF3\uFF08\u62AC\u9AD8\u5C42\u7EA7\u907F\u514D\u88AB obsidian-prism \u9876\u90E8\u6DE1\u51FA\u5E55\u5E03\u538B\u7070\uFF09 \u2500\u2500 */
.atk-top-strip {
  position: relative;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 34px;
  padding: 4px 12px;
  border-bottom: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.16)));
  background: color-mix(in srgb, var(--background, #111318) 92%, var(--secondary, #1e222a));
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12px;
  flex-shrink: 0;
  box-sizing: border-box;
}

html[data-ag-cs-style] .atk-top-strip {
  background: color-mix(in srgb, var(--background, #111318) 88%, transparent);
}

html[data-ag-cs-style]:not([data-ag-cs-perf-mode="performance"]):not([data-ag-cs-motion="off"]) .atk-top-strip {
  backdrop-filter: blur(10px);
}

.atk-top-strip-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  overflow-x: auto;
  scrollbar-width: thin;
}

.atk-top-strip-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.atk-crumb-parent {
  appearance: none;
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22)));
  background: var(--ag-cs-pill-bg, transparent);
  color: var(--secondary-foreground, #cbd5e1);
  height: 22px;
  padding: 0 8px;
  border-radius: var(--ag-cs-r-sm, 6px);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 180px;
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.atk-crumb-parent:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #fff) 7%, transparent));
  border-color: var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.32)));
  color: var(--foreground, #fff);
}

.atk-crumb-parent-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-crumb-sep {
  color: var(--muted-foreground, #64748b);
  opacity: 0.6;
  flex-shrink: 0;
  user-select: none;
}

.atk-crumb-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.atk-branch-pill {
  appearance: none;
  border: 1px solid transparent;
  background: var(--ag-cs-pill-bg, color-mix(in srgb, var(--foreground, #e5e7eb) 5%, transparent));
  color: var(--muted-foreground, #94a3b8);
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 170px;
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.atk-branch-pill:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 10%, transparent));
  color: var(--foreground, #f8fafc);
}

.atk-branch-pill.is-current {
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 14%, transparent);
  border-color: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 36%, transparent);
  color: var(--foreground, #f8fafc);
  font-weight: 600;
}

.atk-branch-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-bookmark-summary-btn {
  appearance: none;
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22)));
  background: var(--ag-cs-pill-bg, transparent);
  color: var(--secondary-foreground, #cbd5e1);
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.atk-bookmark-summary-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  border-color: var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.32)));
  color: var(--foreground, #f8fafc);
}

/* \u2500\u2500 3. \u5DE6\u4FA7\u591A\u7EA7\u53EF\u6298\u53E0\u5206\u652F\u76EE\u5F55\u6811\uFF08\u5916\u7F6E\u5706\u89D2\u8FDE\u63A5\u7EBF + \u5BF9\u9F50\u524D\u5BFC\u69FD\u4F4D + \u60AC\u505C\u4EA4\u53C9\u64CD\u4F5C\uFF09 \u2500\u2500 */
[data-atk-header-host="1"] {
  display: flex !important;
  align-items: center !important;
  justify-content: space-between !important;
  gap: 6px;
}

.atk-tree-toolbar {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  flex-shrink: 0;
  margin-left: auto;
}

.atk-tree-parent-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.atk-tree-parent-row > a,
.atk-tree-parent-row > button:not(.atk-tree-chevron):not(.atk-tree-icon-btn),
.atk-tree-parent-row > span:not(.atk-tree-lead):not(.atk-tree-parent-meta) {
  min-width: 0;
}

.atk-tree-tool-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.atk-tree-tool-btn:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent);
  color: var(--foreground, #f8fafc);
}

.atk-tree-lead {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.atk-tree-leaf-icon {
  color: var(--muted-foreground, #94a3b8);
  opacity: 0.48;
  transition: opacity 120ms ease, color 120ms ease;
}

.atk-tree-row:hover .atk-tree-leaf-icon,
.atk-tree-row[data-selected="true"] .atk-tree-leaf-icon {
  opacity: 0.9;
  color: var(--primary, #6b93ff);
}

.atk-tree-chevron {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  width: 16px;
  height: 16px;
  padding: 0;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transform: rotate(90deg);
  transition: transform 150ms ease, background-color 120ms ease, color 120ms ease;
}

.atk-tree-chevron[data-collapsed="true"] {
  transform: rotate(0deg);
}

.atk-tree-chevron:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 10%, transparent);
  color: var(--foreground, #f8fafc);
}

.atk-tree-parent-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  flex-shrink: 0;
}

.atk-tree-parent-hover-actions {
  display: inline-flex;
  align-items: center;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}

.atk-tree-parent-row:hover .atk-tree-parent-hover-actions,
.atk-tree-parent-row:focus-within .atk-tree-parent-hover-actions {
  opacity: 1;
  pointer-events: auto;
}

.atk-branch-badge {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground, #94a3b8);
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 7%, transparent);
}

.atk-running-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--primary, #4f7df3);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary, #4f7df3) 24%, transparent);
  display: inline-block;
  flex-shrink: 0;
  animation: atk-pulse 1.5s ease-in-out infinite;
}

@keyframes atk-pulse {
  0%, 100% {
    opacity: 0.55;
    transform: scale(0.9);
  }
  50% {
    opacity: 1;
    transform: scale(1.12);
  }
}

.atk-tree-children {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  padding-left: 25px;
  transition: grid-template-rows 160ms ease, opacity 140ms ease;
}

.atk-tree-children[data-atk-depth="0"] {
  padding-left: 15px;
}

.atk-tree-children[data-atk-depth="4"] {
  padding-left: 6px;
}

.atk-tree-children[data-collapsed="true"] {
  grid-template-rows: 0fr;
  opacity: 0;
  pointer-events: none;
}

.atk-tree-children-inner {
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

/* \u5916\u7F6E\u6811\u5F62\u8FDE\u63A5\u7EBF\uFF1A\u5B8C\u5168\u5728\u9009\u4E2D\u6001\u9AD8\u4EAE\u80F6\u56CA\u5DE6\u4FA7\u901A\u9053\u7ED8\u5236\uFF0C\u7EDD\u4E0D\u5207\u5272\u9009\u4E2D\u80CC\u666F */
.atk-tree-branch-item {
  position: relative;
  display: flex;
  flex-direction: column;
}

.atk-tree-branch-item::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 1px;
  pointer-events: none;
  background: linear-gradient(
    to bottom,
    var(--atk-tree-line) 0 9px,
    transparent 9px 15px,
    var(--atk-tree-line) 15px 100%
  );
}

.atk-tree-branch-item:last-child::before {
  bottom: auto;
  height: 9px;
  background: var(--atk-tree-line);
}

.atk-tree-branch-item::after {
  content: '';
  position: absolute;
  left: 0;
  top: 9px;
  width: 10px;
  height: 6px;
  border-left: 1px solid var(--atk-tree-line);
  border-bottom: 1px solid var(--atk-tree-line);
  border-bottom-left-radius: 6px;
  pointer-events: none;
}

.atk-tree-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  margin-left: 12px;
  margin-top: 1px;
  padding: 3px 6px;
  border-radius: 7px;
  cursor: pointer;
  user-select: none;
  color: var(--secondary-foreground, #cbd5e1);
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12.5px;
  transition: background-color 120ms ease, color 120ms ease;
}

.atk-tree-row:hover {
  background: var(--sidebar-muted, color-mix(in srgb, var(--foreground, #fff) 6%, transparent));
  color: var(--foreground, #f8fafc);
}

.atk-tree-row[data-selected="true"] {
  background: var(--sidebar-secondary, color-mix(in srgb, var(--primary, #4f7df3) 14%, transparent));
  color: var(--foreground, #f8fafc);
  font-weight: 500;
}

.atk-tree-row-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-tree-row-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  transition: opacity 110ms ease;
}

.atk-tree-turn-tag {
  padding: 1px 5px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 6%, transparent);
  font-size: 10.5px;
  color: var(--muted-foreground, #94a3b8);
  opacity: 0.85;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

/* \u60AC\u505C\u64CD\u4F5C\u6309\u94AE\u53E0\u653E\u5728\u53F3\u4FA7\u540C\u4F4D\u7F6E\u5E76\u4E0E\u5143\u4FE1\u606F\u4EA4\u53C9\u6DE1\u5165\uFF0C\u6807\u9898\u5BBD\u5EA6\u4FDD\u6301\u96F6\u6296\u52A8 */
.atk-tree-row-actions {
  position: absolute;
  right: 5px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 110ms ease;
}

.atk-tree-row:hover .atk-tree-row-meta,
.atk-tree-row:focus-within .atk-tree-row-meta {
  opacity: 0;
}

.atk-tree-row:hover .atk-tree-row-actions,
.atk-tree-row:focus-within .atk-tree-row-actions {
  opacity: 1;
  pointer-events: auto;
}

.atk-tree-icon-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.atk-tree-icon-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 10%, transparent));
  color: var(--foreground, #f8fafc);
}

/* \u9690\u85CF\u5DF2\u63A5\u7BA1\u5B50\u5206\u652F\u7684\u539F\u751F\u5916\u5C42\u5305\u88C5\u69FD\u4F4D\uFF0C\u517C\u5BB9\u865A\u62DF\u5217\u8868 ResizeObserver \u6298\u53E0\u9AD8\u5EA6\uFF08\u96F6 :has \u5F00\u9500\uFF09 */
[data-atk-hidden-child="1"] {
  height: 0 !important;
  min-height: 0 !important;
  max-height: 0 !important;
  padding-top: 0 !important;
  padding-bottom: 0 !important;
  margin-top: 0 !important;
  margin-bottom: 0 !important;
  border: 0 !important;
  overflow: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
  visibility: hidden !important;
}

/* \u2500\u2500 3b. Obsidian Prism \u4FA7\u8FB9\u680F\u89C6\u89C9\u81EA\u9002\u5E94\uFF08\u81EA\u52A8\u5BF9\u9F50 30px \u69FD\u4F4D\u300124px \u7D27\u51D1\u884C\u9AD8\u3001\u53D1\u5149\u9009\u4E2D\u5361\u4E0E 52px \u6536\u8D77\u6001\uFF09 \u2500\u2500 */
html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-parent-row {
  position: relative !important;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-parent-row > .atk-tree-lead {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 2;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-children[data-atk-depth="0"] {
  padding-left: 17px;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-children:not([data-atk-depth="0"]):not([data-atk-depth="4"]) {
  padding-left: 28px;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-children:not([data-collapsed="true"]) > .atk-tree-children-inner {
  padding: 1px 2px 3px 0;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-row {
  min-height: 28px;
  padding: 3px 8px 3px 9px;
  margin-right: 2px;
  border-radius: var(--ag-cs-r-sm, 6px);
  font-size: 13px;
  font-weight: 400;
  color: var(--muted-foreground, #94a3b8);
  transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 140ms ease, box-shadow 160ms ease;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-row:hover:not([data-selected="true"]) {
  background-color: var(--_sr, var(--ag-cs-hover-wash, var(--sidebar-muted)));
  color: var(--foreground);
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-row[data-selected="true"] {
  border-radius: var(--ag-cs-r-md, 8px);
  background-color: var(--_ss, var(--sidebar-secondary));
  background-image: radial-gradient(
    58% 130% at 0% 50%,
    color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 11%, transparent),
    transparent 68%
  );
  box-shadow: var(--_sy, none);
  color: var(--foreground);
  font-weight: 500;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"] .atk-tree-row[data-selected="true"]::after {
  content: '';
  position: absolute;
  inset: 5px auto 5px 3px;
  width: 2.5px;
  border-radius: 999px;
  background: var(--_sb, var(--primary, #4f7df3));
  box-shadow: var(--_sg, none);
  pointer-events: none;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-theme="light"] .atk-tree-row[data-selected="true"] {
  background-image: radial-gradient(
    54% 130% at 0% 50%,
    color-mix(in srgb, var(--ag-cs-accent, var(--primary, #2563eb)) 8%, transparent),
    transparent 66%
  );
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-compact="on"] .atk-tree-row {
  min-height: 24px;
  padding-block: 1.5px;
  font-size: 12.5px;
  line-height: 16px;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-compact="on"] .atk-tree-branch-item::before {
  background: linear-gradient(
    to bottom,
    var(--atk-tree-line) 0 7px,
    transparent 7px 13px,
    var(--atk-tree-line) 13px 100%
  );
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-compact="on"] .atk-tree-branch-item:last-child::before {
  height: 7px;
  background: var(--atk-tree-line);
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-compact="on"] .atk-tree-branch-item::after {
  top: 7px;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-collapsed="1"] :is(.atk-tree-children, .atk-tree-toolbar, .atk-tree-lead, .atk-tree-parent-meta) {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

html[data-ag-cs-style][data-ag-cs-sidebar="on"][data-ag-cs-sidebar-collapsed="1"] .atk-tree-children {
  height: 0 !important;
  overflow: hidden !important;
}

/* \u2500\u2500 4. Portal \u6D6E\u5C42\uFF1AToast & Popover\uFF08\u6D45/\u6DF1\u8272\u7EDF\u4E00\uFF0C\u4E0E obsidian-prism \u73BB\u7483\u6D6E\u5C42\u65E0\u75D5\u878D\u5408\uFF09 \u2500\u2500 */
.atk-portal {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483640;
}

.atk-toast {
  position: fixed;
  right: 18px;
  bottom: 18px;
  pointer-events: auto;
  max-width: min(360px, calc(100vw - 36px));
  padding: 8px 13px;
  border-radius: var(--ag-cs-r-lg, 10px);
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--foreground, #f8fafc);
  background: var(--ag-cs-popover-bg, var(--card, #181b22));
  border: 1px solid var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.25)));
  box-shadow: var(--ag-cs-surface-sh, 0 12px 32px rgba(0, 0, 0, 0.28));
}

.atk-toast[data-tone="error"] {
  border-color: color-mix(in srgb, var(--error, #dc2626) 55%, transparent);
}

.atk-toast[data-tone="success"] {
  border-color: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 55%, transparent);
}

.atk-popover,
html[data-ag-cs-style] .atk-popover[role] {
  position: fixed !important;
  pointer-events: auto !important;
  min-width: 220px;
  max-width: 320px;
  padding: 6px !important;
  border-radius: var(--ag-cs-r-lg, 12px) !important;
  background-color: var(--ag-cs-popover-bg, var(--card, #181b22)) !important;
  background-image: var(--_sh, none) !important;
  color: var(--foreground, #f8fafc) !important;
  border: 1px solid var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.24))) !important;
  box-shadow: var(--ag-cs-surface-sh, 0 14px 36px rgba(0, 0, 0, 0.3)) !important;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  box-sizing: border-box;
}

html[data-ag-cs-style]:not([data-ag-cs-perf-mode="performance"]):not([data-ag-cs-motion="off"]) :is(.atk-popover, .atk-toast) {
  backdrop-filter: blur(16px) saturate(140%) !important;
}

.atk-popover.atk-popover-form,
html[data-ag-cs-style] .atk-popover.atk-popover-form[role] {
  padding: 12px !important;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.atk-popover-title {
  font-size: 13px;
  font-weight: 600;
}

.atk-popover-desc {
  font-size: 12px;
  color: var(--muted-foreground, #94a3b8);
  line-height: 1.45;
}

.atk-input {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--ag-cs-r-sm, 8px);
  border: 1px solid var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.26)));
  background: var(--ag-cs-tonal-0, var(--background, #0f1116));
  color: var(--foreground, #f8fafc);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  box-sizing: border-box;
}

.atk-input:focus {
  border-color: var(--ag-cs-accent, var(--primary, #4f7df3));
}

.atk-popover-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.atk-btn {
  appearance: none;
  height: 28px;
  padding: 0 11px;
  border-radius: var(--ag-cs-r-sm, 7px);
  border: 1px solid var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.24)));
  background: var(--ag-cs-pill-bg, transparent);
  color: var(--secondary-foreground, #cbd5e1);
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.atk-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  color: var(--foreground, #f8fafc);
}

.atk-btn-primary {
  border-color: transparent;
  background: var(--ag-cs-accent, var(--primary, #4f7df3));
  color: var(--primary-foreground, #ffffff);
}

.atk-btn-primary:hover {
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 88%, var(--foreground, #000000));
  color: var(--primary-foreground, #ffffff);
}

.atk-btn-danger {
  border-color: transparent;
  background: var(--error, #dc2626);
  color: #ffffff;
}

.atk-btn-danger:hover {
  background: color-mix(in srgb, var(--error, #dc2626) 86%, #000000);
  color: #ffffff;
}

.atk-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.atk-menu-sep,
html[data-ag-cs-style] .atk-menu .atk-menu-sep[role="separator"] {
  height: 1px !important;
  margin: 3px 6px !important;
  border: 0 !important;
  background: var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.18))) !important;
}

.atk-menu-item,
html[data-ag-cs-style] .atk-menu .atk-menu-item[role="menuitem"] {
  appearance: none;
  border: 0 !important;
  background: transparent !important;
  box-shadow: none !important;
  color: var(--foreground, #f8fafc) !important;
  min-height: 28px !important;
  padding: 5px 10px !important;
  border-radius: var(--ag-cs-r-sm, 7px) !important;
  text-align: left;
  font-size: 12.5px !important;
  font-weight: 450;
  font-family: inherit;
  cursor: pointer;
  transition: background-color 110ms ease, color 110ms ease !important;
}

.atk-menu-item:hover,
html[data-ag-cs-style] .atk-menu .atk-menu-item[role="menuitem"]:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent)) !important;
  box-shadow: none !important;
  color: var(--foreground, #f8fafc) !important;
}

.atk-menu-item.is-danger,
html[data-ag-cs-style] .atk-menu .atk-menu-item.is-danger[role="menuitem"] {
  color: var(--error, #dc2626) !important;
}

.atk-menu-item.is-danger:hover,
html[data-ag-cs-style] .atk-menu .atk-menu-item.is-danger[role="menuitem"]:hover {
  background: color-mix(in srgb, var(--error, #dc2626) 11%, transparent) !important;
  color: var(--error, #dc2626) !important;
}

.atk-bm-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 260px;
  overflow-y: auto;
}

.atk-bm-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
}

.atk-bm-item:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 6%, transparent);
}

.atk-bm-info {
  min-width: 0;
  flex: 1 1 auto;
}

.atk-bm-label {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-bm-excerpt {
  font-size: 11px;
  color: var(--muted-foreground, #94a3b8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-bm-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

/* \u2500\u2500 5. \u5206\u652F\u7EE7\u627F\u5386\u53F2\u56DE\u653E\u6D41\uFF08\u539F\u751F & Obsidian Prism \u65E0\u75D5\u878D\u5408\uFF09 \u2500\u2500 */
.atk-branch-history-scroller {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
}

.atk-branch-history {
  width: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--foreground, #eef2f7);
}

.atk-branch-history[data-atk-in-column="0"] {
  max-width: 780px;
  margin: 0 auto;
  padding: 16px 24px 8px;
}

.atk-branch-history[data-atk-in-column="1"] {
  padding: 14px 0 6px;
}

.atk-hist-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 11px;
  border-radius: var(--ag-cs-r-md, 10px);
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.2)));
  background: color-mix(in srgb, var(--primary, #4f7df3) 5%, var(--card, rgba(255, 255, 255, 0.03)));
  font-size: 12px;
}

html[data-ag-cs-style][data-ag-cs-theme="light"] .atk-hist-header {
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #2563eb)) 4.5%, var(--_k0, rgba(255, 255, 255, 0.78)));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 4px 12px -8px rgba(15, 23, 42, 0.14);
}

.atk-hist-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  flex-wrap: wrap;
}

.atk-hist-toggle-main {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--foreground, #eef2f7);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}

.atk-hist-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  color: var(--muted-foreground, #94a3b8);
  transform: rotate(90deg);
  transition: transform 150ms ease, color 120ms ease;
  flex-shrink: 0;
}

.atk-branch-history[data-collapsed="true"] .atk-hist-chevron {
  transform: rotate(0deg);
}

.atk-hist-fork-icon {
  color: var(--ag-cs-accent, var(--primary, #4f7df3));
  flex-shrink: 0;
}

.atk-hist-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-hist-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 88%, var(--foreground, #eef2f7));
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 11%, transparent);
  border: 1px solid color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 22%, transparent);
  white-space: nowrap;
}

.atk-hist-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.atk-hist-header-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--ag-cs-r-sm, 6px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.atk-hist-header-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  border-color: var(--ag-cs-border-1, transparent);
  color: var(--foreground, #eef2f7);
}

.atk-hist-body {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  transition: grid-template-rows 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
}

.atk-hist-body[data-collapsed="true"] {
  grid-template-rows: 0fr;
  opacity: 0;
  pointer-events: none;
}

.atk-hist-body-inner {
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.atk-hist-empty {
  padding: 12px 14px;
  border-radius: var(--ag-cs-r-md, 10px);
  border: 1px dashed var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.24)));
  color: var(--muted-foreground, #94a3b8);
  font-size: 12.5px;
  text-align: center;
}

.atk-hist-load-more {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 4px 0 2px;
}

.atk-hist-load-more-btn,
.atk-hist-load-all-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22)));
  background: var(--ag-cs-pill-bg, color-mix(in srgb, var(--foreground, #e5e7eb) 4.5%, transparent));
  color: var(--muted-foreground, #94a3b8);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.atk-hist-load-more-btn:hover,
.atk-hist-load-all-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--primary, #4f7df3) 10%, transparent));
  border-color: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 32%, transparent);
  color: var(--foreground, #eef2f7);
}

.atk-hist-segment {
  display: flex;
  align-items: center;
}

.atk-hist-segment-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.2)));
  background: var(--ag-cs-pill-bg, color-mix(in srgb, var(--foreground, #e5e7eb) 4%, transparent));
  color: var(--muted-foreground, #94a3b8);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.atk-hist-segment-btn:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  color: var(--foreground, #eef2f7);
}

.atk-hist-turn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  opacity: 0.94;
  content-visibility: auto;
  contain-intrinsic-size: auto 180px;
  transition: opacity 140ms ease;
}

.atk-hist-turn:hover {
  opacity: 1;
}

.atk-hist-user-row {
  display: flex;
  justify-content: flex-end;
  width: 100%;
}

.atk-hist-user-bubble {
  max-width: 82%;
  padding: 10px 15px;
  border-radius: 16px;
  border: 1px solid var(--_kb, var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22))));
  background-color: var(--_k0, var(--card, color-mix(in srgb, var(--foreground, #e5e7eb) 6%, var(--background, #0f1116))));
  color: var(--foreground, #eef2f7);
  font-size: 14px;
  line-height: 1.58;
  white-space: pre-wrap;
  word-break: break-word;
  box-shadow: 0 2px 10px -6px color-mix(in srgb, #000000 18%, transparent);
}

html[data-ag-cs-style] .atk-hist-user-bubble {
  background-image: linear-gradient(rgba(255, 255, 255, 0.025), transparent 55%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 6px 20px -10px rgba(0, 0, 0, 0.44);
}

html[data-ag-cs-style][data-ag-cs-theme="light"] .atk-hist-user-bubble {
  background-image: none;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.85), 0 4px 14px -8px rgba(15, 23, 42, 0.14);
}

.atk-hist-tools {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: var(--ag-cs-r-sm, 6px);
  font-size: 12px;
  line-height: 1.45;
  color: var(--muted-foreground, #94a3b8);
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 3.5%, transparent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.atk-hist-assistant {
  font-size: 14px;
  line-height: 1.65;
  color: var(--foreground, #eef2f7);
  word-break: break-word;
}

.atk-hist-assistant > :first-child {
  margin-top: 0;
}

.atk-hist-assistant > :last-child {
  margin-bottom: 0;
}

.atk-md-p {
  margin: 0 0 10px;
}

.atk-md-h {
  margin: 14px 0 8px;
  font-weight: 600;
  line-height: 1.38;
  color: var(--foreground, #eef2f7);
}

.atk-md-h1 {
  font-size: 17px;
}

.atk-md-h2 {
  font-size: 15.5px;
}

.atk-md-h3,
.atk-md-h4 {
  font-size: 14px;
}

.atk-md-list {
  margin: 0 0 10px;
  padding-left: 20px;
}

.atk-md-list li {
  margin: 4px 0;
}

.atk-md-quote {
  margin: 8px 0 10px;
  padding: 4px 0 4px 12px;
  border-left: 2.5px solid var(--ag-cs-border-2, var(--border, rgba(148, 163, 184, 0.35)));
  color: var(--secondary-foreground, var(--muted-foreground, #94a3b8));
}

.atk-md-hr {
  border: 0;
  border-top: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.2)));
  margin: 12px 0;
}

.atk-md-inline-code {
  font-family: var(--ag-cs-mono-stack, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
  font-size: 12.5px;
  padding: 1px 5px;
  border-radius: var(--ag-cs-r-sm, 5px);
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 7%, transparent);
  border: 1px solid var(--ag-cs-border-1, transparent);
}

.atk-md-file-pill,
.atk-md-conv-link {
  appearance: none;
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  margin: 0 1px;
  border-radius: var(--ag-cs-r-sm, 5px);
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.24)));
  background: var(--ag-cs-pill-bg, color-mix(in srgb, var(--foreground, #e5e7eb) 6%, transparent));
  color: var(--link, var(--primary, #4f7df3));
  font-family: var(--ag-cs-mono-stack, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
  font-size: 12.5px;
  line-height: 1.5;
  cursor: pointer;
  vertical-align: baseline;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.atk-md-conv-link {
  font-family: inherit;
  font-weight: 500;
}

.atk-md-file-pill:hover,
.atk-md-conv-link:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--primary, #4f7df3) 12%, transparent));
  border-color: color-mix(in srgb, var(--primary, #4f7df3) 40%, transparent);
}

.atk-md-link {
  color: var(--link, var(--primary, #4f7df3));
  text-decoration: underline;
  text-underline-offset: 2px;
}

.atk-md-code-block {
  margin: 10px 0;
  border-radius: var(--ag-cs-r-md, 9px);
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22)));
  background: var(--_cw, color-mix(in srgb, var(--card, #181c24) 85%, var(--background, #0f1116)));
  box-shadow: var(--_bs, none);
  overflow: hidden;
}

.atk-md-code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
  border-bottom: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.16)));
  font-size: 11px;
  color: var(--muted-foreground, #94a3b8);
}

.atk-md-code-lang {
  font-family: var(--ag-cs-mono-stack, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
  text-transform: lowercase;
}

.atk-md-code-copy {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted-foreground, #94a3b8);
  font: inherit;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.atk-md-code-copy:hover {
  background: var(--ag-cs-hover-wash, color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent));
  color: var(--foreground, #eef2f7);
}

.atk-md-pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--ag-cs-mono-stack, var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace));
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--foreground, #eef2f7);
}

.atk-md-table-wrap {
  margin: 10px 0;
  overflow-x: auto;
  border-radius: var(--ag-cs-r-md, 9px);
  border: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.22)));
}

.atk-md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.atk-md-table th,
.atk-md-table td {
  padding: 6px 10px;
  text-align: left;
  border-bottom: 1px solid var(--ag-cs-border-1, var(--border, rgba(148, 163, 184, 0.15)));
}

.atk-md-table th {
  font-weight: 600;
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 4%, transparent);
}

.atk-md-table tbody tr:last-child td {
  border-bottom: 0;
}

.atk-hist-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 8px;
}

.atk-hist-divider-line {
  flex: 1 1 auto;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent,
    color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 28%, var(--border, rgba(148, 163, 184, 0.25))),
    transparent
  );
}

.atk-hist-divider-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 24%, var(--border, rgba(148, 163, 184, 0.2)));
  background: color-mix(in srgb, var(--ag-cs-accent, var(--primary, #4f7df3)) 7%, var(--background, transparent));
  color: var(--muted-foreground, #94a3b8);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .atk-tooltip,
  .atk-fork-track,
  .atk-turn-bar,
  .atk-tree-children,
  .atk-tree-chevron,
  .atk-hist-body,
  .atk-hist-chevron,
  .atk-running-dot,
  .atk-turn-flash {
    animation: none !important;
    transition: none !important;
  }
}
`;

  // src/ui/entry.ts
  var STYLE_ID = "agy-thread-kit-styles";
  var FEATURES = [
    turnForkFeature,
    sidebarTreeFeature,
    breadcrumbBarFeature,
    branchHistoryFeature,
    turnBookmarksFeature
  ];
  function createDefaultClientState() {
    return {
      lineage: {},
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: {
        ...DEFAULT_SETTINGS,
        features: { ...DEFAULT_SETTINGS.features }
      }
    };
  }
  function mountThreadKitRuntime(doc = document, win = window) {
    const existing = win.__agyThreadKit;
    if (existing) {
      existing.destroy();
    }
    let state = createDefaultClientState();
    let stateRevision = 0;
    let destroyed = false;
    let syncTimer = null;
    let hydrateTimer = null;
    let observedBody = null;
    const mountedFeatures = /* @__PURE__ */ new Set();
    function ensureStylesInjected() {
      const target = doc.head || doc.documentElement;
      if (target && !doc.getElementById(STYLE_ID)) {
        const styleEl = markOwned(doc.createElement("style"));
        styleEl.id = STYLE_ID;
        styleEl.textContent = styles_default;
        target.appendChild(styleEl);
      }
    }
    ensureStylesInjected();
    const host = createHostBridge(doc, win);
    const rpc = createRpcClient(win);
    const toast = createToastController(doc);
    const tooltips = createTooltipController(doc, win);
    const popovers = createPopoverManager(doc, win);
    const ctx = {
      doc,
      win,
      host,
      rpc,
      toast,
      popovers,
      getState: () => state,
      applyState: (next) => {
        stateRevision += 1;
        state = next;
        sync();
      },
      getStrings: () => getStrings(resolveUiLocale(state.settings.language, doc)),
      syncAll: () => scheduleSync()
    };
    const Observer = win.MutationObserver ?? globalThis.MutationObserver;
    const observer = Observer ? new Observer((records) => {
      for (const rec of records) {
        if (!isOwnedElement(rec.target)) {
          scheduleSync();
          break;
        }
      }
    }) : null;
    function ensureBodyObserver() {
      if (!observer || !doc.body || observedBody === doc.body) return;
      observer.disconnect();
      observer.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-selected", "data-cascade-id", "data-conv-id", "data-running", "data-streaming"]
      });
      observedBody = doc.body;
    }
    function sync() {
      if (destroyed) return;
      ensureStylesInjected();
      ensureBodyObserver();
      host.probe();
      tooltips.prune();
      const flags = state.settings.features;
      for (const mod of FEATURES) {
        const enabled = flags[mod.id] !== false;
        if (enabled) {
          if (!mountedFeatures.has(mod.id)) {
            mod.mount?.(ctx);
            mountedFeatures.add(mod.id);
          }
          mod.sync(ctx);
        } else if (mountedFeatures.has(mod.id)) {
          mod.unmount(ctx);
          mountedFeatures.delete(mod.id);
        }
      }
    }
    function scheduleSync() {
      if (destroyed || syncTimer !== null) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        sync();
      }, 60);
    }
    ensureBodyObserver();
    const onDomReady = () => {
      ensureStylesInjected();
      ensureBodyObserver();
      scheduleSync();
    };
    if (!doc.body) {
      doc.addEventListener("DOMContentLoaded", onDomReady, { once: true });
    }
    const unsubStore = host.subscribe(() => scheduleSync());
    const onPopState = () => scheduleSync();
    win.addEventListener("popstate", onPopState);
    if (typeof win.__agyThreadKitCall === "function") {
      hydrateTimer = setTimeout(() => {
        hydrateTimer = null;
        if (destroyed) return;
        const revBefore = stateRevision;
        void rpc.call("getState").then((res) => {
          if (destroyed || stateRevision !== revBefore) return;
          const fresh = res.state ?? (res.ok ? res.data : void 0);
          if (fresh) {
            stateRevision += 1;
            state = fresh;
            sync();
          }
        });
      }, 0);
    }
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (hydrateTimer !== null) {
        clearTimeout(hydrateTimer);
        hydrateTimer = null;
      }
      doc.removeEventListener("DOMContentLoaded", onDomReady);
      observer?.disconnect();
      observedBody = null;
      unsubStore();
      win.removeEventListener("popstate", onPopState);
      for (const mod of FEATURES) {
        if (mountedFeatures.has(mod.id)) {
          mod.unmount(ctx);
        }
      }
      mountedFeatures.clear();
      resetTurnResolverCache();
      tooltips.destroy();
      popovers.destroy();
      toast.destroy();
      rpc.destroy();
      doc.getElementById(STYLE_ID)?.remove();
      doc.getElementById("atk-overlay-portal")?.remove();
      const w = win;
      if (w.__agyThreadKit === runtime) {
        delete w.__agyThreadKit;
      }
    }
    const runtime = {
      setInitialState: (next) => {
        state = next;
      },
      applyState: (next) => {
        stateRevision += 1;
        state = next;
        sync();
      },
      sync,
      destroy,
      setTransport: (transport) => {
        rpc.setTransport(transport);
      },
      setNavigateHandler: (handler) => {
        host.setNavigateHandler(handler);
      },
      getState: () => state,
      host
    };
    win.__agyThreadKit = runtime;
    return runtime;
  }
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const w = window;
    w.__agyThreadKitMount = () => mountThreadKitRuntime(document, window);
    if (w.__agyThreadKitAutoMount !== false) {
      mountThreadKitRuntime(document, window).sync();
    }
  }
})();
