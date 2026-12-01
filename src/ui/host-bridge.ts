import type { ConversationSummary } from '../core/types.ts'
import { HOST_SELECTORS, isHtmlElement, queryAll } from './selectors.ts'

interface HostFiberStore {
  getState?: () => {
    trajectorySummaries?: { summaries?: Record<string, RawHostSummary> }
    conversation?: { summaries?: Record<string, RawHostSummary> }
  }
  subscribe?: (cb: () => void) => (() => void) | void
}

interface HostFiberRouter {
  navigate?: (arg: unknown) => unknown
  subscribe?: (event: string, cb: () => void) => (() => void) | void
  state?: {
    location?: {
      pathname?: string
    }
  }
}

interface RawHostSummary {
  annotations?: { title?: string; archived?: boolean; hidden?: boolean; pinned?: boolean }
  summary?: string
  title?: string
  projectId?: string
  workspaceId?: string
  lastModifiedTime?: unknown
  updatedAt?: unknown
  createdTime?: unknown
  status?: unknown
  killed?: boolean
  archived?: boolean
  forkParentConversationId?: string
  trajectoryType?: unknown
  trajectoryMetadata?: {
    parentConversationId?: string
    isBattleModeFork?: boolean
    sourceMetadata?: { hideFromConversationList?: boolean }
  }
  notFullyIdle?: boolean
  hasRunningSubagents?: boolean
  hasActiveChildren?: boolean
}

const OWNED_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ['data-agy-thread-kit', '1'],
  ['translate', 'no'],
  ['data-no-translate', 'true'],
  ['data-ag-localization-skip', 'true'],
  ['data-agy-no-translate', 'true'],
  ['data-antigravity-zh-skip', '1'],
  ['data-ag-no-i18n', '1'],
  ['data-ag-owned', '1'],
]

/** 为插件自建 DOM 打上豁免标记，确保与 obsidian-prism 及宿主翻译完全隔离共存。 */
export function markOwned<T extends Element>(el: T): T {
  for (const [k, v] of OWNED_ATTRS) {
    el.setAttribute(k, v)
  }
  return el
}

export function isOwnedElement(node: Node | null | undefined): boolean {
  if (!node) return false
  const el =
    typeof (node as Element).closest === 'function'
      ? (node as Element)
      : (node as Node).parentElement
  return Boolean(el?.closest('[data-agy-thread-kit="1"]'))
}

function parseTsMs(raw: unknown): number {
  if (raw === null || raw === undefined || raw === '') return 0
  if (typeof raw === 'bigint' || typeof raw === 'number') {
    const num = Number(raw)
    if (!Number.isFinite(num) || num <= 0) return 0
    return num < 1e11 ? Math.floor(num * 1000) : Math.floor(num)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim()
    if (/^\d+(?:\.\d+)?$/.test(s)) return parseTsMs(Number(s))
    const parsed = Date.parse(s)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  if (typeof raw === 'object') {
    const obj = raw as { seconds?: unknown; sec?: unknown; nanos?: unknown }
    const sec = Number(obj.seconds ?? obj.sec)
    if (Number.isFinite(sec) && sec > 0) {
      const nanos = Number(obj.nanos ?? 0)
      return Math.floor(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0))
    }
  }
  return 0
}

function isSummaryVisible(s: RawHostSummary | undefined): boolean {
  if (!s || typeof s !== 'object') return false
  if (s.killed || s.archived || s.annotations?.archived || s.annotations?.hidden) return false
  const meta = s.trajectoryMetadata
  if (meta?.parentConversationId || meta?.isBattleModeFork || meta?.sourceMetadata?.hideFromConversationList) {
    return false
  }
  const tt = s.trajectoryType
  return tt !== 'SIDE_QUESTION' && tt !== 'COMMIT_MESSAGE_GENERATION' && tt !== 2 && tt !== 3
}

function isSummaryRunning(s: RawHostSummary): boolean {
  const st = s.status
  return (
    st === 2 ||
    st === 4 ||
    st === 'RUNNING' ||
    st === 'CASCADE_RUN_STATUS_RUNNING' ||
    Boolean(s.notFullyIdle || s.hasRunningSubagents || s.hasActiveChildren)
  )
}

function findFiberRoot(doc: Document): Record<string, unknown> | null {
  const rootEl = doc.getElementById('root') || doc.body?.firstElementChild
  if (!rootEl) return null
  const key = Object.keys(rootEl).find(
    (k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'),
  )
  if (!key) return null
  const raw = (rootEl as unknown as Record<string, unknown>)[key] as
    | { current?: Record<string, unknown>; stateNode?: { current?: Record<string, unknown> } }
    | undefined
  return raw?.current || raw?.stateNode?.current || (raw as Record<string, unknown>) || null
}

/** 从原生或模拟侧栏行提取会话 ID。 */
export function getRowConversationId(rowEl: Element | null | undefined): string {
  if (!rowEl) return ''
  const direct =
    rowEl.getAttribute('data-cascade-id') ||
    rowEl.getAttribute('data-conv-id') ||
    rowEl.getAttribute('data-conversation-id') ||
    ''
  if (direct.trim()) return direct.trim()

  const href = rowEl.getAttribute('href') || rowEl.querySelector('a[href]')?.getAttribute('href') || ''
  const match = /\/c\/([^/?#]+)/.exec(href)
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }
  return ''
}

export function extractRowTitle(rowEl: Element, fallback: string): string {
  const explicit = rowEl.getAttribute('data-title') || rowEl.querySelector('[data-atk-row-title]')?.textContent
  if (explicit?.trim()) return explicit.trim()
  for (const el of rowEl.querySelectorAll('.truncate, span')) {
    if (isOwnedElement(el)) continue
    const text = el.textContent?.trim() || ''
    if (text) return text
  }
  return fallback
}

export interface HostBridge {
  probe: () => void
  subscribe: (onChange: () => void) => () => void
  getActiveConversationId: () => string
  readConversations: (untitledLabel: string) => ConversationSummary[]
  navigateToConversation: (conversationId: string) => boolean
  setNavigateHandler: (handler: ((conversationId: string) => void) | null) => void
  setExternalConversationsProvider: (provider: (() => ConversationSummary[]) | null) => void
}

/**
 * 宿主只读适配器：桥接 Antigravity React Fiber Store/Router 并提供 DOM 兜底。
 */
export function createHostBridge(doc: Document, win: Window): HostBridge {
  let store: HostFiberStore | null = null
  let router: HostFiberRouter | null = null
  let customNavigate: ((id: string) => void) | null = null
  let externalProvider: (() => ConversationSummary[]) | null = null
  const listeners = new Set<() => void>()
  let storeUnsub: (() => void) | null = null
  let routerUnsub: (() => void) | null = null
  let lastProbeFailAt = 0
  let probeFailCount = 0
  let lastStoreSummariesRef: unknown = null
  let lastStoreSummariesLabel = ''
  let lastStoreById = new Map<string, ConversationSummary>()
  let lastNotifiedSummariesRef: unknown = null
  let lastNotifiedPathname = ''

  function getProbeCooldownMs(): number {
    // 指数退避（2s -> 6s -> 15s -> 30s），避免未命中 Fiber 结构时周期性卡顿主线程
    if (probeFailCount <= 1) return 2000
    if (probeFailCount === 2) return 6000
    if (probeFailCount === 3) return 15_000
    return 30_000
  }

  function notifyListeners(): void {
    for (const cb of listeners) {
      try {
        cb()
      } catch {
        // ignore subscriber errors
      }
    }
  }

  function bindHostSubscriptions(): void {
    if (listeners.size === 0) return
    if (store && !storeUnsub && typeof store.subscribe === 'function') {
      try {
        const initState = store.getState?.()
        lastNotifiedSummariesRef =
          initState?.trajectorySummaries?.summaries ?? initState?.conversation?.summaries ?? null
        lastNotifiedPathname = router?.state?.location?.pathname ?? win.location?.pathname ?? ''
        const unsub = store.subscribe(() => {
          // 仅在会话摘要对象引用或当前路由真正变化时才通知 UI，过滤掉流式吐字/编辑器等高频无关 dispatch
          const st = store?.getState?.()
          const curSummaries = st?.trajectorySummaries?.summaries ?? st?.conversation?.summaries ?? null
          const curPath = router?.state?.location?.pathname ?? win.location?.pathname ?? ''
          if (curSummaries === lastNotifiedSummariesRef && curPath === lastNotifiedPathname) {
            return
          }
          lastNotifiedSummariesRef = curSummaries
          lastNotifiedPathname = curPath
          notifyListeners()
        })
        storeUnsub = typeof unsub === 'function' ? unsub : () => {}
      } catch {
        storeUnsub = null
      }
    }
    if (router && !routerUnsub && typeof router.subscribe === 'function') {
      try {
        lastNotifiedPathname = router.state?.location?.pathname ?? win.location?.pathname ?? ''
        const unsub = router.subscribe('onResolved', () => {
          const curPath = router?.state?.location?.pathname ?? win.location?.pathname ?? ''
          if (curPath === lastNotifiedPathname) return
          lastNotifiedPathname = curPath
          notifyListeners()
        })
        routerUnsub = typeof unsub === 'function' ? unsub : () => {}
      } catch {
        routerUnsub = null
      }
    }
  }

  function disposeHostSubscriptions(): void {
    if (storeUnsub) {
      try {
        storeUnsub()
      } catch {
        // ignore
      }
      storeUnsub = null
    }
    if (routerUnsub) {
      try {
        routerUnsub()
      } catch {
        // ignore
      }
      routerUnsub = null
    }
  }

  function probe(): void {
    if (store && router) {
      bindHostSubscriptions()
      return
    }
    const now = Date.now()
    if (lastProbeFailAt > 0 && now - lastProbeFailAt < getProbeCooldownMs()) {
      return
    }
    const start = findFiberRoot(doc)
    if (!start) {
      probeFailCount += 1
      lastProbeFailAt = now
      return
    }

    const seen = new Set<object>()
    const queue: Array<Record<string, unknown>> = [start]
    for (let i = 0; i < queue.length && i < 3000; i++) {
      const fiber = queue[i]
      if (!fiber || typeof fiber !== 'object' || seen.has(fiber)) continue
      seen.add(fiber)
      const mp = fiber.memoizedProps as Record<string, unknown> | undefined
      const val = mp?.value as Record<string, unknown> | undefined
      if (!store && val?.store && typeof (val.store as HostFiberStore).getState === 'function') {
        store = val.store as HostFiberStore
      }
      if (
        !router &&
        val &&
        typeof val.navigate === 'function' &&
        typeof val.state === 'object' &&
        val.state !== null &&
        'location' in val.state
      ) {
        router = val as unknown as HostFiberRouter
      }
      if (!router && mp?.router && typeof (mp.router as HostFiberRouter).navigate === 'function') {
        router = mp.router as HostFiberRouter
      }
      if (store && router) break
      if (fiber.child && typeof fiber.child === 'object') queue.push(fiber.child as Record<string, unknown>)
      if (fiber.sibling && typeof fiber.sibling === 'object') queue.push(fiber.sibling as Record<string, unknown>)
    }
    if (!store || !router) {
      probeFailCount += 1
      lastProbeFailAt = now
    } else {
      probeFailCount = 0
      lastProbeFailAt = 0
    }
    bindHostSubscriptions()
  }

  function subscribe(onChange: () => void): () => void {
    listeners.add(onChange)
    probe()
    return () => {
      listeners.delete(onChange)
      if (listeners.size === 0) {
        disposeHostSubscriptions()
      }
    }
  }

  function getActiveConversationId(): string {
    const pathname = router?.state?.location?.pathname || win.location?.pathname || ''
    const match = /\/c\/([^/?#]+)/.exec(pathname)
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1])
      } catch {
        return match[1]
      }
    }
    const selected = doc.querySelector(
      `${HOST_SELECTORS.sidebarRow.primary}[data-selected="true"]:not([data-agy-thread-kit="1"])`,
    )
    const fromRow = getRowConversationId(selected)
    if (fromRow) return fromRow

    const convView = doc.querySelector('[data-testid="conversation-view"][data-cascade-id]')
    return convView?.getAttribute('data-cascade-id')?.trim() || ''
  }

  function readConversations(untitledLabel: string): ConversationSummary[] {
    if (externalProvider) {
      return externalProvider()
    }
    probe()

    const st = store?.getState?.()
    const summaries = st?.trajectorySummaries?.summaries || st?.conversation?.summaries
    let byId: Map<string, ConversationSummary>
    if (summaries && typeof summaries === 'object') {
      if (summaries === lastStoreSummariesRef && untitledLabel === lastStoreSummariesLabel) {
        byId = lastStoreById
      } else {
        byId = new Map<string, ConversationSummary>()
        for (const [id, s] of Object.entries(summaries)) {
          if (!id || !isSummaryVisible(s)) continue
          byId.set(id, {
            id,
            title: (s.annotations?.title || s.summary || s.title || '').trim() || untitledLabel,
            projectId: s.projectId || s.workspaceId || undefined,
            updatedAt: parseTsMs(s.lastModifiedTime) || parseTsMs(s.updatedAt) || parseTsMs(s.createdTime),
            pinned: Boolean(s.annotations?.pinned),
            running: isSummaryRunning(s),
            forkParentConversationId: s.forkParentConversationId || undefined,
          })
        }
        lastStoreSummariesRef = summaries
        lastStoreSummariesLabel = untitledLabel
        lastStoreById = byId
      }
    } else {
      byId = new Map<string, ConversationSummary>()
    }

    // 补充扫描当前侧栏 DOM 行，保留宿主可见顺序与模拟环境兼容；已从 Store 命中的行跳过 DOM 标题查询
    const domList: ConversationSummary[] = []
    const seenDom = new Set<string>()
    const nowMs = Date.now()
    for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
      if (isOwnedElement(row)) continue
      const id = getRowConversationId(row)
      if (!id || seenDom.has(id)) continue
      seenDom.add(id)
      const fromStore = byId.get(id)
      if (fromStore) {
        const domRunning =
          fromStore.running ||
          row.getAttribute('data-running') === 'true' ||
          Boolean(row.querySelector(HOST_SELECTORS.sidebarRunningSpinner.primary))
        domList.push(domRunning === fromStore.running ? fromStore : { ...fromStore, running: domRunning })
      } else {
        const domRunning =
          row.getAttribute('data-running') === 'true' ||
          Boolean(row.querySelector(HOST_SELECTORS.sidebarRunningSpinner.primary))
        domList.push({
          id,
          title: extractRowTitle(row, untitledLabel),
          updatedAt: nowMs - domList.length * 1000,
          pinned: row.getAttribute('data-pinned') === 'true',
          running: domRunning,
          forkParentConversationId: row.getAttribute('data-fork-parent-id') || undefined,
        })
      }
    }

    // 把 Store 中但未在 DOM 渲染的会话也并入末尾，确保跨项目也能查到祖先标题
    for (const [id, item] of byId.entries()) {
      if (!seenDom.has(id)) domList.push(item)
    }
    return domList
  }

  function navigateViaDomFallback(conversationId: string, href: string): boolean {
    // 查找原生侧栏行并优先点击内部链接切换（比点击外层容器更稳定）
    for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
      if (isOwnedElement(row)) continue
      if (getRowConversationId(row) === conversationId && isHtmlElement(row)) {
        const innerLink = row.querySelector('a[href]')
        if (isHtmlElement(innerLink)) {
          innerLink.click()
          return true
        }
        row.click()
        return true
      }
    }

    const link = doc.querySelector(`a[href="${href}"]`)
    if (isHtmlElement(link)) {
      link.click()
      return true
    }

    if (win.history?.pushState) {
      win.history.pushState({}, '', href)
      const PopEvt =
        (win as unknown as { PopStateEvent?: typeof PopStateEvent }).PopStateEvent ??
        globalThis.PopStateEvent
      if (typeof PopEvt === 'function') {
        win.dispatchEvent(new PopEvt('popstate'))
      }
    }
    return false
  }

  function navigateToConversation(conversationId: string): boolean {
    if (!conversationId) return false
    if (customNavigate) {
      customNavigate(conversationId)
      return true
    }
    probe()
    const href = `/c/${encodeURIComponent(conversationId)}`
    if (router && typeof router.navigate === 'function') {
      const tryHrefThenDom = (): void => {
        try {
          const second = router?.navigate?.({ to: href })
          if (second && typeof (second as Promise<unknown>).catch === 'function') {
            ;(second as Promise<unknown>).catch(() => navigateViaDomFallback(conversationId, href))
          }
        } catch {
          navigateViaDomFallback(conversationId, href)
        }
      }
      try {
        const first = router.navigate({ to: '/c/$cascadeId', params: { cascadeId: conversationId } })
        if (first && typeof (first as Promise<unknown>).catch === 'function') {
          ;(first as Promise<unknown>).catch(() => tryHrefThenDom())
        }
        return true
      } catch {
        tryHrefThenDom()
        return true
      }
    }

    return navigateViaDomFallback(conversationId, href)
  }

  return {
    probe,
    subscribe,
    getActiveConversationId,
    readConversations,
    navigateToConversation,
    setNavigateHandler: (handler) => {
      customNavigate = handler
    },
    setExternalConversationsProvider: (provider) => {
      externalProvider = provider
    },
  }
}
