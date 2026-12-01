import { buildConversationForest } from '../core/lineage-tree.ts'
import { DEFAULT_SETTINGS } from '../core/settings.ts'
import type { ClientStateSnapshot, ConversationSummary, ForestResult } from '../core/types.ts'
import { createPopoverManager } from './components/popover.ts'
import { createToastController } from './components/toast.ts'
import { branchHistoryFeature } from './features/branch-history.ts'
import { sidebarTreeFeature } from './features/sidebar-tree.ts'
import { turnBookmarksFeature } from './features/turn-bookmarks.ts'
import { turnForkFeature } from './features/turn-fork.ts'
import type { FeatureModule, UiContext } from './features/types.ts'
import { createHostBridge, isOwnedElement, markOwned } from './host-bridge.ts'
import { getStrings, resolveUiLocale } from './i18n.ts'
import { createRpcClient, type RpcTransport } from './rpc-client.ts'
import CSS_TEXT from './styles.css'
import { resetTurnResolverCache } from './turn-resolver.ts'

const STYLE_ID = 'agy-thread-kit-styles'

const FEATURES: readonly FeatureModule[] = [
  turnForkFeature,
  sidebarTreeFeature,
  branchHistoryFeature,
  turnBookmarksFeature,
]

export interface ThreadKitRuntime {
  setInitialState: (next: ClientStateSnapshot) => void
  applyState: (next: ClientStateSnapshot) => void
  sync: () => void
  destroy: () => void
  setTransport: (transport: RpcTransport | null) => void
  setNavigateHandler: (handler: ((conversationId: string) => void) | null) => void
  getState: () => ClientStateSnapshot
  readonly host: ReturnType<typeof createHostBridge>
}

function createDefaultClientState(): ClientStateSnapshot {
  return {
    lineage: {},
    detachedIds: [],
    collapsedIds: [],
    bookmarks: {},
    settings: {
      ...DEFAULT_SETTINGS,
      features: { ...DEFAULT_SETTINGS.features },
    },
  }
}

export function mountThreadKitRuntime(
  doc: Document = document,
  win: Window = window,
): ThreadKitRuntime {
  const existing = (win as unknown as { __agyThreadKit?: ThreadKitRuntime }).__agyThreadKit
  if (existing) {
    existing.destroy()
  }

  let state = createDefaultClientState()
  let stateSig = JSON.stringify(state)
  let stateRevision = 0
  let destroyed = false
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  let syncTimerDueAt = 0
  let hydrateTimer: ReturnType<typeof setTimeout> | null = null
  let observedBody: HTMLElement | null = null
  let dirtySidebar = true
  let dirtyConv = true
  const mountedFeatures = new Set<string>()

  function ensureStylesInjected(): void {
    const target = doc.head || doc.documentElement
    if (target && !doc.getElementById(STYLE_ID)) {
      const styleEl = markOwned(doc.createElement('style'))
      styleEl.id = STYLE_ID
      styleEl.textContent = CSS_TEXT
      target.appendChild(styleEl)
    }
  }
  ensureStylesInjected()

  const host = createHostBridge(doc, win)
  const rpc = createRpcClient(win)
  const toast = createToastController(doc)
  const popovers = createPopoverManager(doc, win)
  let syncForestCache: {
    readonly conversations: readonly ConversationSummary[]
    readonly forest: ForestResult
  } | null = null

  function getConversationsAndForest(): {
    readonly conversations: readonly ConversationSummary[]
    readonly forest: ForestResult
  } {
    if (syncForestCache) return syncForestCache
    const strings = getStrings(resolveUiLocale(state.settings.language, doc))
    const conversations = host.readConversations(strings.untitled)
    const forest = buildConversationForest(
      conversations,
      state.lineage,
      state.collapsedIds,
      state.detachedIds,
    )
    syncForestCache = { conversations, forest }
    return syncForestCache
  }

  function applyStateIfChanged(next: ClientStateSnapshot): void {
    const nextSig = JSON.stringify(next)
    if (stateRevision > 0 && nextSig === stateSig) return
    stateSig = nextSig
    stateRevision += 1
    state = next
    dirtySidebar = true
    dirtyConv = true
    sync()
  }

  const ctx: UiContext = {
    doc,
    win,
    host,
    rpc,
    toast,
    popovers,
    getState: () => state,
    applyState: applyStateIfChanged,
    getStrings: () => getStrings(resolveUiLocale(state.settings.language, doc)),
    getConversationsAndForest,
    syncAll: () => scheduleSync(true, true, 16),
  }

  const SIDEBAR_SCOPE_SELECTOR = '[data-testid="conversation-list-sidebar"], aside'
  const CONV_SCOPE_SELECTOR = '[data-testid="conversation-view"], main'

  // 监听 DOM 变化：过滤插件自有节点 + 按侧栏/对话区定向标脏，完全忽略编辑器/终端/无关面板的高频 DOM 变动
  const Observer =
    (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
    globalThis.MutationObserver
  const observer = Observer
    ? new Observer((records: MutationRecord[]) => {
        let hitSidebar = false
        let hitConv = false
        for (const rec of records) {
          if (isOwnedElement(rec.target)) continue
          if (rec.type === 'childList') {
            const added = Array.from(rec.addedNodes)
            const removed = Array.from(rec.removedNodes)
            const touchedCount = added.length + removed.length
            if (
              touchedCount > 0 &&
              added.every((n) => isOwnedElement(n)) &&
              removed.every((n) => isOwnedElement(n))
            ) {
              continue
            }
          }
          const targetEl = rec.target.nodeType === 1 ? (rec.target as Element) : rec.target.parentElement
          if (!targetEl) continue
          if (targetEl.closest(SIDEBAR_SCOPE_SELECTOR)) {
            hitSidebar = true
          } else if (targetEl.closest(CONV_SCOPE_SELECTOR)) {
            hitConv = true
          } else if (targetEl === doc.body || targetEl.querySelector?.(`${SIDEBAR_SCOPE_SELECTOR}, ${CONV_SCOPE_SELECTOR}`)) {
            hitSidebar = true
            hitConv = true
          }
          if (hitSidebar && hitConv) break
        }
        if (hitSidebar || hitConv) {
          scheduleSync(hitSidebar, hitConv)
        }
      })
    : null

  function ensureBodyObserver(): void {
    if (!observer || !doc.body || observedBody === doc.body) return
    observer.disconnect()
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-selected', 'data-cascade-id', 'data-conv-id', 'data-running', 'data-streaming'],
    })
    observedBody = doc.body
  }

  function sync(forceAll = false): void {
    if (destroyed) return
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
      syncTimerDueAt = 0
    }
    const runSidebar = forceAll || dirtySidebar
    const runConv = forceAll || dirtyConv
    dirtySidebar = false
    dirtyConv = false
    if (!runSidebar && !runConv) return

    syncForestCache = null
    ensureStylesInjected()
    ensureBodyObserver()
    host.probe()
    try {
      const flags = state.settings.features
      for (const mod of FEATURES) {
        const enabled = flags[mod.id] !== false
        if (enabled) {
          const isSidebarMod = mod.id === 'sidebarTree'
          if (isSidebarMod && !runSidebar && mountedFeatures.has(mod.id)) continue
          if (!isSidebarMod && !runConv && mountedFeatures.has(mod.id)) continue
          if (!mountedFeatures.has(mod.id)) {
            mod.mount?.(ctx)
            mountedFeatures.add(mod.id)
          }
          mod.sync(ctx)
        } else if (mountedFeatures.has(mod.id)) {
          mod.unmount(ctx)
          mountedFeatures.delete(mod.id)
        }
      }
    } finally {
      syncForestCache = null
    }
  }

  function scheduleSync(sidebar = true, conv = true, delayMs = 140): void {
    if (destroyed) return
    if (sidebar) dirtySidebar = true
    if (conv) dirtyConv = true
    const dueAt = Date.now() + delayMs
    if (syncTimer !== null) {
      if (dueAt >= syncTimerDueAt) return
      clearTimeout(syncTimer)
    }
    syncTimerDueAt = dueAt
    syncTimer = setTimeout(() => {
      syncTimer = null
      syncTimerDueAt = 0
      sync()
    }, delayMs)
  }

  ensureBodyObserver()
  const onDomReady = (): void => {
    ensureStylesInjected()
    ensureBodyObserver()
    scheduleSync(true, true, 16)
  }
  if (!doc.body) {
    doc.addEventListener('DOMContentLoaded', onDomReady, { once: true })
  }

  const unsubStore = host.subscribe(() => scheduleSync(true, true, 32))
  const onPopState = (): void => scheduleSync(true, true, 16)
  win.addEventListener('popstate', onPopState)

  // 窗口刷新（Ctrl+R）或重载后主动向守护进程拉取最新权威状态，避免停留在旧文档注入快照
  if (typeof (win as unknown as { __agyThreadKitCall?: unknown }).__agyThreadKitCall === 'function') {
    hydrateTimer = setTimeout(() => {
      hydrateTimer = null
      if (destroyed) return
      const revBefore = stateRevision
      void rpc.call<ClientStateSnapshot>('getState').then((res) => {
        if (destroyed || stateRevision !== revBefore) return
        const fresh = res.state ?? (res.ok ? res.data : undefined)
        if (fresh) {
          applyStateIfChanged(fresh)
        }
      })
    }, 0)
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    if (hydrateTimer !== null) {
      clearTimeout(hydrateTimer)
      hydrateTimer = null
    }
    doc.removeEventListener('DOMContentLoaded', onDomReady)
    observer?.disconnect()
    observedBody = null
    unsubStore()
    win.removeEventListener('popstate', onPopState)

    for (const mod of FEATURES) {
      if (mountedFeatures.has(mod.id)) {
        mod.unmount(ctx)
      }
    }
    mountedFeatures.clear()
    resetTurnResolverCache()
    popovers.destroy()
    toast.destroy()
    rpc.destroy()
    doc.getElementById(STYLE_ID)?.remove()
    doc.getElementById('atk-overlay-portal')?.remove()

    const w = win as unknown as { __agyThreadKit?: ThreadKitRuntime }
    if (w.__agyThreadKit === runtime) {
      delete w.__agyThreadKit
    }
  }

  const runtime: ThreadKitRuntime = {
    setInitialState: (next) => {
      state = next
      stateSig = JSON.stringify(next)
      dirtySidebar = true
      dirtyConv = true
    },
    applyState: (next) => {
      applyStateIfChanged(next)
    },
    sync: () => sync(true),
    destroy,
    setTransport: (transport) => {
      rpc.setTransport(transport)
    },
    setNavigateHandler: (handler) => {
      host.setNavigateHandler(handler)
    },
    getState: () => state,
    host,
  }

  ;(win as unknown as { __agyThreadKit?: ThreadKitRuntime }).__agyThreadKit = runtime
  return runtime
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  let isTopFrame = true
  try {
    isTopFrame = window.top === window
  } catch {
    isTopFrame = false
  }
  if (isTopFrame) {
    const w = window as unknown as {
      __agyThreadKitAutoMount?: boolean
      __agyThreadKitMount?: () => ThreadKitRuntime
    }
    w.__agyThreadKitMount = () => mountThreadKitRuntime(document, window)
    if (w.__agyThreadKitAutoMount !== false) {
      mountThreadKitRuntime(document, window).sync()
    }
  }
}
