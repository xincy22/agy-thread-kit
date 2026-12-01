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
  let stateRevision = 0
  let destroyed = false
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  let hydrateTimer: ReturnType<typeof setTimeout> | null = null
  let observedBody: HTMLElement | null = null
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

  const ctx: UiContext = {
    doc,
    win,
    host,
    rpc,
    toast,
    popovers,
    getState: () => state,
    applyState: (next) => {
      stateRevision += 1
      state = next
      sync()
    },
    getStrings: () => getStrings(resolveUiLocale(state.settings.language, doc)),
    getConversationsAndForest,
    syncAll: () => scheduleSync(),
  }

  // 监听 DOM 变化但严格忽略插件自身节点（含插入/移除自有子节点的 childList 记录），防止触发冗余空转 sync
  const Observer =
    (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver ??
    globalThis.MutationObserver
  const observer = Observer
    ? new Observer((records: MutationRecord[]) => {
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
          scheduleSync()
          break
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

  function sync(): void {
    if (destroyed) return
    syncForestCache = null
    ensureStylesInjected()
    ensureBodyObserver()
    host.probe()
    try {
      const flags = state.settings.features
      for (const mod of FEATURES) {
        const enabled = flags[mod.id] !== false
        if (enabled) {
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

  function scheduleSync(): void {
    if (destroyed || syncTimer !== null) return
    syncTimer = setTimeout(() => {
      syncTimer = null
      sync()
    }, 60)
  }

  ensureBodyObserver()
  const onDomReady = (): void => {
    ensureStylesInjected()
    ensureBodyObserver()
    scheduleSync()
  }
  if (!doc.body) {
    doc.addEventListener('DOMContentLoaded', onDomReady, { once: true })
  }

  const unsubStore = host.subscribe(() => scheduleSync())
  const onPopState = (): void => scheduleSync()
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
          stateRevision += 1
          state = fresh
          sync()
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
    },
    applyState: (next) => {
      stateRevision += 1
      state = next
      sync()
    },
    sync,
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
