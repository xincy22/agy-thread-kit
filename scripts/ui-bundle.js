"use strict";
(() => {
  // src/core/settings.ts
  var FEATURE_IDS = Object.freeze([
    "turnFork",
    "sidebarTree",
    "breadcrumbBar",
    "turnBookmarks",
    "treeBulkActions"
  ]);
  var DEFAULT_FEATURE_FLAGS = Object.freeze({
    turnFork: true,
    sidebarTree: true,
    breadcrumbBar: true,
    turnBookmarks: true,
    treeBulkActions: true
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
      fallback: 'button[aria-label*="stop" i]'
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
    return Boolean(
      queryOne(convView, HOST_SELECTORS.composerStopButton) || queryOne(doc, HOST_SELECTORS.composerStopButton)
    );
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
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return raw < 1e11 ? Math.floor(raw * 1e3) : Math.floor(raw);
    }
    if (typeof raw === "string" && raw.trim()) {
      const num = Number(raw);
      if (Number.isFinite(num) && num > 0) return parseTsMs(num);
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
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
    return st === 2 || st === "RUNNING" || st === "CASCADE_RUN_STATUS_RUNNING" || Boolean(s.notFullyIdle || s.hasRunningSubagents || s.hasActiveChildren);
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
    const span = rowEl.querySelector(".truncate, span");
    const text = span?.textContent?.trim() || "";
    return text || fallback;
  }
  function createHostBridge(doc, win) {
    let store = null;
    let router = null;
    let customNavigate = null;
    let externalProvider = null;
    function probe() {
      if (store && router) return;
      const start = findFiberRoot(doc);
      if (!start) return;
      const seen = /* @__PURE__ */ new Set();
      const queue = [start];
      for (let i = 0; i < queue.length && i < 6e3; i++) {
        const fiber = queue[i];
        if (!fiber || typeof fiber !== "object" || seen.has(fiber)) continue;
        seen.add(fiber);
        const mp = fiber.memoizedProps;
        const val = mp?.value;
        if (!store && val?.store && typeof val.store.getState === "function") {
          store = val.store;
        }
        if (!router && val && typeof val.navigate === "function") {
          router = val;
        }
        if (!router && mp?.router && typeof mp.router.navigate === "function") {
          router = mp.router;
        }
        if (store && router) break;
        if (fiber.child && typeof fiber.child === "object") queue.push(fiber.child);
        if (fiber.sibling && typeof fiber.sibling === "object") queue.push(fiber.sibling);
      }
    }
    function subscribe(onChange) {
      probe();
      if (!store || typeof store.subscribe !== "function") return () => {
      };
      const unsub = store.subscribe(onChange);
      return typeof unsub === "function" ? unsub : () => {
      };
    }
    function getActiveConversationId() {
      const match = /\/c\/([^/?#]+)/.exec(win.location?.pathname || "");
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
    function navigateToConversation(conversationId) {
      if (!conversationId) return;
      if (customNavigate) {
        customNavigate(conversationId);
        return;
      }
      probe();
      const href = `/c/${encodeURIComponent(conversationId)}`;
      if (router && typeof router.navigate === "function") {
        try {
          router.navigate({ to: "/c/$cascadeId", params: { cascadeId: conversationId } });
          return;
        } catch {
          try {
            router.navigate({ to: href });
            return;
          } catch {
          }
        }
      }
      for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
        if (isOwnedElement(row)) continue;
        if (getRowConversationId(row) === conversationId && isHtmlElement(row)) {
          row.click();
          return;
        }
      }
      const link = doc.querySelector(`a[href="${href}"]`);
      if (isHtmlElement(link)) {
        link.click();
        return;
      }
      if (win.history?.pushState) {
        win.history.pushState({}, "", href);
        const PopEvt = win.PopStateEvent ?? globalThis.PopStateEvent;
        if (typeof PopEvt === "function") {
          win.dispatchEvent(new PopEvt("popstate"));
        }
      }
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
  function positionPanel(panel, anchorEl, win) {
    const rect = anchorEl.getBoundingClientRect();
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 800;
    const pw = panel.offsetWidth || 260;
    const ph = panel.offsetHeight || 120;
    let left = Math.min(Math.max(8, rect.left), Math.max(8, vw - pw - 10));
    let top = rect.bottom + 6;
    if (top + ph > vh - 10) {
      top = Math.max(8, rect.top - ph - 6);
    }
    if (rect.width === 0 && rect.height === 0) {
      left = Math.max(16, Math.round((vw - pw) / 2));
      top = Math.max(16, Math.round(vh * 0.25));
    }
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }
  function createPopoverManager(doc, win) {
    let activeEl = null;
    let cleanupFns = [];
    function close() {
      for (const fn of cleanupFns) fn();
      cleanupFns = [];
      activeEl?.remove();
      activeEl = null;
    }
    function mountPanel(anchorEl, panel, onDismiss) {
      close();
      const portal = ensurePortal(doc);
      if (!portal) {
        onDismiss?.();
        return;
      }
      portal.appendChild(panel);
      activeEl = panel;
      positionPanel(panel, anchorEl, win);
      const onKey = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
          onDismiss?.();
        }
      };
      const onPointerDown = (e) => {
        const target = e.target;
        if (target && (panel.contains(target) || anchorEl.contains(target))) return;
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
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.role = "menuitem";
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
    let pendingAnchor = null;
    let showTimer = null;
    let lastClosedAt = 0;
    let recentPointerDown = false;
    let pointerResetTimer = null;
    function clearTimer() {
      if (showTimer !== null) {
        clearTimeout(showTimer);
        showTimer = null;
      }
      pendingAnchor = null;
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
      pendingAnchor = anchorEl;
      showTimer = setTimeout(() => {
        showTimer = null;
        const target = pendingAnchor;
        pendingAnchor = null;
        if (target) renderFor(target);
      }, delay);
    }
    const onMouseOver = (evt) => {
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      if (anchor === activeAnchor || anchor === pendingAnchor) return;
      scheduleShow(anchor, false);
    };
    const onMouseOut = (evt) => {
      const anchor = findTipAnchor(evt.target);
      if (!anchor) return;
      const related = evt.relatedTarget;
      if (related && anchor.contains(related)) return;
      if (pendingAnchor === anchor) {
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
      if (pendingAnchor === anchor) clearTimer();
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
      } else if (pendingAnchor && !pendingAnchor.isConnected) {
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
        branchCtx.parent?.conversation.id ?? "",
        branchCtx.parent?.conversation.title ?? "",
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
      if (branchCtx.parent) {
        const parentBtn = markOwned(ctx.doc.createElement("button"));
        parentBtn.type = "button";
        parentBtn.className = "atk-crumb-parent";
        parentBtn.title = `${strings.breadcrumbParentPrefix}: ${branchCtx.parent.conversation.title}`;
        const pText = ctx.doc.createElement("span");
        pText.className = "atk-crumb-parent-label";
        pText.textContent = branchCtx.parent.conversation.title;
        parentBtn.append(createIcon(ctx.doc, "arrowUpLeft", 12), pText);
        parentBtn.addEventListener("click", (evt) => {
          evt.stopPropagation();
          ctx.host.navigateToConversation(branchCtx.parent.conversation.id);
        });
        inner.appendChild(parentBtn);
        const sep = ctx.doc.createElement("span");
        sep.className = "atk-crumb-sep";
        sep.textContent = "/";
        inner.appendChild(sep);
        for (const sib of branchCtx.siblings) {
          inner.appendChild(buildBranchPill(ctx, sib, sib.conversation.id === activeId));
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
  var HEADER_HOST_SELECTOR = '.sec-title, [data-testid="pinned-section-header"], [data-testid="section-header"], [data-testid="coordinator-section-header"]';
  function cssEscape(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return value.replace(/["\\]/g, "\\$&");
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
        `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-conv-id="${esc}"]:not([data-agy-thread-kit="1"])`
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
  }
  async function confirmAndArchive(ctx, anchorEl, ids, isBatchChildren) {
    if (ids.length === 0) return;
    const strings = ctx.getStrings();
    if (isBatchChildren) {
      const confirmed = await ctx.popovers.openConfirm({
        anchorEl,
        title: strings.archiveConfirmTitle,
        message: strings.archiveConfirmBody(ids.length),
        confirmLabel: strings.confirm,
        cancelLabel: strings.cancel,
        danger: true
      });
      if (!confirmed) return;
    }
    const res = await ctx.rpc.call("archiveBranches", {
      conversationIds: ids,
      mode: "archive"
    });
    if (res.state) ctx.applyState(res.state);
    if (res.ok) {
      ctx.toast.show(strings.archivedToast(ids.length), "success");
    }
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
    if (node.forkTurnIndex) {
      const turnTag = ctx.doc.createElement("span");
      turnTag.className = "atk-tree-turn-tag";
      turnTag.textContent = `#${node.forkTurnIndex}`;
      metaWrap.appendChild(turnTag);
    }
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
    moreBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      const menuItems = [
        {
          id: "rename",
          label: strings.rename,
          onSelect: () => {
            void promptRename(ctx, moreBtn, node);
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
          danger: true,
          onSelect: () => {
            const toArchive = [cid, ...collectDescendantIds(forest, cid)];
            void confirmAndArchive(ctx, moreBtn, toArchive, toArchive.length > 1);
          }
        }
      ];
      ctx.popovers.openMenu(moreBtn, menuItems);
    });
    actions.appendChild(moreBtn);
    row.appendChild(actions);
    row.addEventListener("click", () => {
      ctx.host.navigateToConversation(cid);
    });
    row.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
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
  function buildTreeSignature(node, activeId, bulkEnabled) {
    const parts = [
      node.conversation.id,
      node.conversation.title,
      String(node.collapsed),
      String(node.conversation.running ? 1 : 0),
      String(node.hasRunningDescendant ? 1 : 0),
      String(node.conversation.id === activeId ? 1 : 0),
      String(bulkEnabled ? 1 : 0)
    ];
    for (const ch of node.children) {
      parts.push(buildTreeSignature(ch, activeId, bulkEnabled));
    }
    return parts.join("");
  }
  function attachChevronAndMetaToNativeRow(ctx, nativeRow, node, forest, bulkEnabled) {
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
      chev2.addEventListener("click", async (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const res = await ctx.rpc.call("toggleCollapse", { conversationId: cid });
        if (res.state) ctx.applyState(res.state);
      });
      lead.appendChild(chev2);
      nativeRow.prepend(lead);
    }
    const chev = findDirectChildByClass(lead, CHEVRON_CLASS);
    if (chev) {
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
    const metaSig = `${node.descendantCount}:${needBadge}:${needRunningDot}:${bulkEnabled}`;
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
      bulkBtn.setAttribute("aria-label", strings.archiveChildren);
      bulkBtn.setAttribute("data-atk-tip", strings.archiveChildren);
      bulkBtn.appendChild(createIcon(ctx.doc, "archive", 12));
      bulkBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        const descendants = collectDescendantIds(forest, cid);
        void confirmAndArchive(ctx, bulkBtn, descendants, true);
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
      btn.addEventListener("click", async (evt) => {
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
        const activeParentIdsInList = /* @__PURE__ */ new Set();
        for (const row of nativeRows) {
          const cid = getRowConversationId(row);
          const node = cid ? forest.byId[cid] : void 0;
          if (!node || node.parentId !== null || node.children.length === 0) {
            detachNativeParentDecorations(row);
            continue;
          }
          activeParentIdsInList.add(cid);
          for (const descId of collectDescendantIds(forest, cid)) {
            hiddenDescendantIds.add(descId);
          }
          attachChevronAndMetaToNativeRow(ctx, row, node, forest, bulkEnabled);
          const sig = buildTreeSignature(node, activeId, bulkEnabled);
          const nextSib = row.nextElementSibling;
          const existingBox = isHtmlElement(nextSib) && nextSib.classList.contains(CHILDREN_CLASS) && nextSib.getAttribute("data-atk-parent-id") === cid ? nextSib : null;
          if (existingBox && existingBox.getAttribute("data-atk-sig") === sig) {
            continue;
          }
          const box = markOwned(ctx.doc.createElement("div"));
          box.className = CHILDREN_CLASS;
          box.setAttribute(ROOT_CHILDREN_ATTR, "1");
          box.setAttribute("data-atk-parent-id", cid);
          box.setAttribute("data-atk-depth", "0");
          box.setAttribute("data-atk-sig", sig);
          box.setAttribute("data-collapsed", String(node.collapsed));
          const inner = ctx.doc.createElement("div");
          inner.className = "atk-tree-children-inner";
          for (const child of node.children) {
            inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest));
          }
          box.appendChild(inner);
          if (existingBox) {
            existingBox.replaceWith(box);
          } else {
            row.after(box);
          }
        }
        for (const orphanBox of listEl.querySelectorAll(`.${CHILDREN_CLASS}[${ROOT_CHILDREN_ATTR}="1"]`)) {
          const pid = orphanBox.getAttribute("data-atk-parent-id") || "";
          if (!activeParentIdsInList.has(pid)) {
            orphanBox.remove();
          }
        }
      }
      syncHideStyle(ctx.doc, hiddenDescendantIds);
      const existingToolbar = ctx.doc.querySelector(`.${TOOLBAR_CLASS}`);
      if (!bulkEnabled || parentIds.length === 0 || lists.length === 0) {
        existingToolbar?.remove();
        for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
          h.removeAttribute(HEADER_HOST_ATTR);
        }
        return;
      }
      const firstList = lists[0];
      const prevEl = firstList.previousElementSibling;
      const innerHeader = firstList.querySelector(HEADER_HOST_SELECTOR);
      const headerHost = prevEl && isHtmlElement(prevEl) && prevEl.matches(HEADER_HOST_SELECTOR) ? prevEl : isHtmlElement(innerHeader) ? innerHeader : null;
      if (existingToolbar) {
        if (headerHost && existingToolbar.parentElement !== headerHost) {
          headerHost.setAttribute(HEADER_HOST_ATTR, "1");
          headerHost.appendChild(existingToolbar);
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

  // src/ui/features/turn-bookmarks.ts
  var BM_BTN_CLASS = "atk-bookmark-btn";
  var BM_PILL_CLASS = "atk-bookmark-summary-btn";
  function extractTurnExcerpt(responseEl) {
    const textRoot = queryOne(responseEl, HOST_SELECTORS.agentResponseText) ?? responseEl;
    return (textRoot.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
  }
  function scrollToTurn(doc, convView, turnIndex) {
    const responses = queryAll(convView, HOST_SELECTORS.agentResponse);
    const target = responses[turnIndex - 1];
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
  function openBookmarksDropdown(ctx, anchorEl, convView, activeId, bookmarks) {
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
          scrollToTurn(ctx.doc, convView, bm.turnIndex);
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
          if (res.ok && res.data?.conversationId) {
            ctx.toast.show(strings.forkSuccess(res.data.title, res.data.forkTurnIndex), "success");
            if (ctx.getState().settings.navigateAfterFork) {
              ctx.host.navigateToConversation(res.data.conversationId);
            }
          }
        });
        actions.append(jumpBtn, forkBtn);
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
      for (let i = 0; i < responses.length; i++) {
        const responseEl = responses[i];
        const turnIndex = i + 1;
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
            void handleBookmarkToggle(ctx, btn, responseEl, t, evt.shiftKey);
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
          openBookmarksDropdown(ctx, pill, convView, curId, curList);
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
  async function performFork(ctx, btn, turnIndex, askCustomTitle) {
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
        ctx.host.navigateToConversation(res.data.conversationId);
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
      const strings = ctx.getStrings();
      const showHoverGuide = ctx.getState().settings.showHoverCutLine;
      for (let i = 0; i < responses.length; i++) {
        const responseEl = responses[i];
        const turnIndex = i + 1;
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
            void performFork(ctx, btn, t, evt.shiftKey);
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
    }
  };

  // src/ui/i18n.ts
  var ZH_STRINGS = {
    forkBtn: "\u5206\u53C9",
    forkTip: (turn) => `\u4ECE\u7B2C ${turn} \u8F6E\u521B\u5EFA\u5206\u652F`,
    forkTipSub: "+ \u70B9\u51FB\u81EA\u5B9A\u4E49\u540D\u79F0",
    forkTrackHint: (turn) => turn <= 1 ? "\u7EE7\u627F\u7B2C 1 \u8F6E \xB7 \u5728\u6B64\u5206\u53C9" : `\u7EE7\u627F 1\u2013${turn} \u8F6E \xB7 \u5728\u6B64\u5206\u53C9`,
    forking: "\u6B63\u5728\u5206\u53C9...",
    forkSuccess: (title, turn) => `\u5DF2\u4ECE\u7B2C ${turn} \u8F6E\u5206\u53C9\u51FA\u300C${title}\u300D`,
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
    bookmarkEmpty: "\u6682\u65E0\u4E66\u7B7E",
    breadcrumbRoot: "\u4E3B\u7EBF",
    breadcrumbParentPrefix: "\u7236\u5BF9\u8BDD",
    branchCountTitle: (count) => `\u5305\u542B ${count} \u4E2A\u5206\u652F`,
    runningDescendantTitle: "\u6298\u53E0\u7684\u5B50\u5206\u652F\u6B63\u5728\u8FD0\u884C",
    rename: "\u91CD\u547D\u540D",
    moreActions: "\u5206\u652F\u64CD\u4F5C",
    renameTitle: "\u91CD\u547D\u540D\u5206\u652F",
    renamePlaceholder: "\u8F93\u5165\u65B0\u7684\u4F1A\u8BDD\u6807\u9898...",
    detach: "\u8131\u79BB\u7236\u8282\u70B9",
    detachedToast: "\u5DF2\u8131\u79BB\u7236\u8282\u70B9\u6210\u4E3A\u72EC\u7ACB\u5BF9\u8BDD",
    archiveBranch: "\u5F52\u6863\u6B64\u5206\u652F",
    archiveChildren: "\u5F52\u6863\u5168\u90E8\u5B50\u5206\u652F",
    archiveConfirmTitle: "\u786E\u8BA4\u5F52\u6863\u5206\u652F",
    archiveConfirmBody: (count) => `\u5C06\u5F52\u6863\u8FD9 ${count} \u4E2A\u5B50\u5206\u652F\u4F1A\u8BDD\uFF08\u53EF\u5728\u5386\u53F2\u4E2D\u6062\u590D\uFF09\uFF0C\u4E3B\u5BF9\u8BDD\u4FDD\u6301\u4E0D\u53D8\u3002`,
    archivedToast: (count) => `\u5DF2\u5F52\u6863 ${count} \u4E2A\u5206\u652F`,
    expandAll: "\u5C55\u5F00\u5168\u90E8\u5206\u652F",
    collapseAll: "\u6536\u8D77\u5168\u90E8\u5206\u652F",
    untitled: "\u672A\u547D\u540D\u4F1A\u8BDD"
  };
  var EN_STRINGS = {
    forkBtn: "Fork",
    forkTip: (turn) => `Fork from Turn #${turn}`,
    forkTipSub: "+ Click to name branch",
    forkTrackHint: (turn) => turn <= 1 ? "Keep #1 \xB7 Split here" : `Keep #1\u2013${turn} \xB7 Split here`,
    forking: "Forking...",
    forkSuccess: (title, turn) => `Forked "${title}" from Turn #${turn}`,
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
    bookmarkEmpty: "No bookmarks yet",
    breadcrumbRoot: "Root",
    breadcrumbParentPrefix: "Parent",
    branchCountTitle: (count) => `${count} nested branch(es)`,
    runningDescendantTitle: "A collapsed child branch is running",
    rename: "Rename",
    moreActions: "Branch actions",
    renameTitle: "Rename Branch",
    renamePlaceholder: "Enter conversation title...",
    detach: "Detach from parent",
    detachedToast: "Detached into standalone conversation",
    archiveBranch: "Archive branch",
    archiveChildren: "Archive all child branches",
    archiveConfirmTitle: "Archive Child Branches",
    archiveConfirmBody: (count) => `Archive ${count} descendant branch(es)? Parent thread stays untouched.`,
    archivedToast: (count) => `Archived ${count} branch(es)`,
    expandAll: "Expand all branches",
    collapseAll: "Collapse all branches",
    untitled: "Untitled"
  };
  function resolveUiLocale(settingLang, doc) {
    if (settingLang === "zh-CN") return "zh-CN";
    if (settingLang === "en") return "en";
    const raw = doc.documentElement.getAttribute("data-ag-cs-lang") || doc.documentElement.lang || (typeof navigator !== "undefined" ? navigator.language : "") || "en";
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

/* \u2500\u2500 0. \u5168\u5C40 Portal \u60AC\u6D6E\u63D0\u793A\uFF08\u7EDD\u4E0D\u88AB\u6EDA\u52A8\u5BB9\u5668\u88C1\u5207\uFF0C\u652F\u6301\u952E\u5E3D\u63D0\u793A\uFF09 \u2500\u2500 */
.atk-tooltip {
  --atk-tip-bg: color-mix(in srgb, var(--card, #181c24) 95%, var(--background, #0f1116));
  --atk-tip-border: color-mix(in srgb, var(--border, rgba(148, 163, 184, 0.24)) 130%, transparent);
  position: fixed;
  pointer-events: none;
  z-index: 2147483642;
  max-width: 260px;
  padding: 6px 10px;
  border-radius: 9px;
  background: var(--atk-tip-bg);
  color: var(--foreground, #eef2f7);
  border: 1px solid var(--atk-tip-border);
  box-shadow:
    0 10px 26px color-mix(in srgb, #000000 32%, transparent),
    0 1px 2px color-mix(in srgb, #000000 16%, transparent);
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 11.5px;
  line-height: 1.35;
  display: flex;
  flex-direction: column;
  gap: 3px;
  animation: atk-tip-in 120ms cubic-bezier(0.22, 1, 0.36, 1);
  transform-origin: center bottom;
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

.atk-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--foreground, #e5e7eb) 18%, transparent);
  border-bottom-width: 1.5px;
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 7%, transparent);
  color: var(--foreground, #eef2f7);
  font-family: inherit;
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: 0.01em;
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
  border-radius: 7px;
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
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent);
  color: var(--foreground, #f3f4f6);
}

.atk-turn-fork-btn:hover,
.atk-turn-fork-btn:focus-visible {
  background: color-mix(in srgb, var(--primary, #4f7df3) 14%, transparent);
  border-color: color-mix(in srgb, var(--primary, #4f7df3) 34%, transparent);
  color: var(--primary, #6b93ff);
  box-shadow: 0 1px 6px color-mix(in srgb, var(--primary, #4f7df3) 14%, transparent);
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

/* \u2500\u2500 2. \u5BF9\u8BDD\u9876\u680F\u5171\u4EAB\u6761\uFF1A\u5206\u652F\u9762\u5305\u5C51 + \u4E66\u7B7E\u5FEB\u8DF3 \u2500\u2500 */
.atk-top-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 34px;
  padding: 4px 12px;
  border-bottom: 1px solid var(--border, rgba(148, 163, 184, 0.16));
  background: color-mix(in srgb, var(--background, #111318) 92%, var(--secondary, #1e222a));
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12px;
  flex-shrink: 0;
  box-sizing: border-box;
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
  border: 1px solid var(--border, rgba(148, 163, 184, 0.22));
  background: transparent;
  color: var(--secondary-foreground, #cbd5e1);
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 180px;
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  flex-shrink: 0;
}

.atk-crumb-parent:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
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
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 5%, transparent);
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
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 10%, transparent);
  color: var(--foreground, #f8fafc);
}

.atk-branch-pill.is-current {
  background: color-mix(in srgb, var(--primary, #4f7df3) 16%, transparent);
  border-color: color-mix(in srgb, var(--primary, #4f7df3) 40%, transparent);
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
  border: 1px solid var(--border, rgba(148, 163, 184, 0.22));
  background: transparent;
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
}

.atk-bookmark-summary-btn:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent);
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
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 10%, transparent);
  color: var(--foreground, #f8fafc);
}

/* \u2500\u2500 4. Portal \u6D6E\u5C42\uFF1AToast & Popover \u2500\u2500 */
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
  border-radius: 10px;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--foreground, #f8fafc);
  background: var(--card, #181b22);
  border: 1px solid var(--border, rgba(148, 163, 184, 0.25));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
}

.atk-toast[data-tone="error"] {
  border-color: rgba(239, 68, 68, 0.55);
}

.atk-toast[data-tone="success"] {
  border-color: color-mix(in srgb, var(--primary, #4f7df3) 55%, transparent);
}

.atk-popover {
  position: fixed;
  pointer-events: auto;
  min-width: 220px;
  max-width: 320px;
  padding: 6px;
  border-radius: 12px;
  background: var(--card, #181b22);
  color: var(--foreground, #f8fafc);
  border: 1px solid var(--border, rgba(148, 163, 184, 0.24));
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.42);
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  box-sizing: border-box;
}

.atk-popover-form {
  padding: 12px;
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
  border-radius: 8px;
  border: 1px solid var(--border, rgba(148, 163, 184, 0.26));
  background: var(--background, #0f1116);
  color: var(--foreground, #f8fafc);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  box-sizing: border-box;
}

.atk-input:focus {
  border-color: var(--primary, #4f7df3);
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
  border-radius: 7px;
  border: 1px solid var(--border, rgba(148, 163, 184, 0.24));
  background: transparent;
  color: var(--secondary-foreground, #cbd5e1);
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
}

.atk-btn:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent);
}

.atk-btn-primary {
  border-color: transparent;
  background: var(--primary, #4f7df3);
  color: #ffffff;
}

.atk-btn-danger {
  border-color: transparent;
  background: #dc2626;
  color: #ffffff;
}

.atk-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.atk-menu-item {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--foreground, #f8fafc);
  padding: 6px 10px;
  border-radius: 7px;
  text-align: left;
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}

.atk-menu-item:hover {
  background: color-mix(in srgb, var(--foreground, #e5e7eb) 8%, transparent);
}

.atk-menu-item.is-danger {
  color: #f87171;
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

@media (prefers-reduced-motion: reduce) {
  .atk-tooltip,
  .atk-fork-track,
  .atk-turn-bar,
  .atk-tree-children,
  .atk-tree-chevron,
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
    let destroyed = false;
    let syncTimer = null;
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
      observer.observe(doc.body, { childList: true, subtree: true });
      observedBody = doc.body;
    }
    function sync() {
      if (destroyed) return;
      ensureStylesInjected();
      ensureBodyObserver();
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
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (syncTimer !== null) {
        clearTimeout(syncTimer);
        syncTimer = null;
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
