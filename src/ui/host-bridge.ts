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
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.floor(raw * 1000) : Math.floor(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw)
    if (Number.isFinite(num) && num > 0) return parseTsMs(num)
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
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
  const span = rowEl.querySelector('.truncate, span')
  const text = span?.textContent?.trim() || ''
  return text || fallback
}

export interface HostBridge {
  probe: () => void
  subscribe: (onChange: () => void) => () => void
  getActiveConversationId: () => string
  readConversations: (untitledLabel: string) => ConversationSummary[]
  navigateToConversation: (conversationId: string) => void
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

  function probe(): void {
    if (store && router) return
    const start = findFiberRoot(doc)
    if (!start) return

    const seen = new Set<object>()
    const queue: Array<Record<string, unknown>> = [start]
    for (let i = 0; i < queue.length && i < 6000; i++) {
      const fiber = queue[i]
      if (!fiber || typeof fiber !== 'object' || seen.has(fiber)) continue
      seen.add(fiber)
      const mp = fiber.memoizedProps as Record<string, unknown> | undefined
      const val = mp?.value as Record<string, unknown> | undefined
      if (!store && val?.store && typeof (val.store as HostFiberStore).getState === 'function') {
        store = val.store as HostFiberStore
      }
      if (!router && val && typeof val.navigate === 'function') {
        router = val as unknown as HostFiberRouter
      }
      if (!router && mp?.router && typeof (mp.router as HostFiberRouter).navigate === 'function') {
        router = mp.router as HostFiberRouter
      }
      if (store && router) break
      if (fiber.child && typeof fiber.child === 'object') queue.push(fiber.child as Record<string, unknown>)
      if (fiber.sibling && typeof fiber.sibling === 'object') queue.push(fiber.sibling as Record<string, unknown>)
    }
  }

  function subscribe(onChange: () => void): () => void {
    probe()
    if (!store || typeof store.subscribe !== 'function') return () => {}
    const unsub = store.subscribe(onChange)
    return typeof unsub === 'function' ? unsub : () => {}
  }

  function getActiveConversationId(): string {
    const match = /\/c\/([^/?#]+)/.exec(win.location?.pathname || '')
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

    const byId = new Map<string, ConversationSummary>()
    const st = store?.getState?.()
    const summaries = st?.trajectorySummaries?.summaries || st?.conversation?.summaries
    if (summaries && typeof summaries === 'object') {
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
    }

    // 补充扫描当前侧栏 DOM 行，保留宿主可见顺序与模拟环境兼容
    const domList: ConversationSummary[] = []
    const seenDom = new Set<string>()
    for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
      if (isOwnedElement(row)) continue
      const id = getRowConversationId(row)
      if (!id || seenDom.has(id)) continue
      seenDom.add(id)
      const fromStore = byId.get(id)
      const domRunning = Boolean(
        row.querySelector(HOST_SELECTORS.sidebarRunningSpinner.primary) ||
          row.getAttribute('data-running') === 'true',
      )
      const domTitle = extractRowTitle(row, untitledLabel)
      domList.push(
        fromStore
          ? {
              ...fromStore,
              running: fromStore.running || domRunning,
            }
          : {
              id,
              title: domTitle,
              updatedAt: Date.now() - domList.length * 1000,
              pinned: row.getAttribute('data-pinned') === 'true',
              running: domRunning,
              forkParentConversationId: row.getAttribute('data-fork-parent-id') || undefined,
            },
      )
    }

    // 把 Store 中但未在 DOM 渲染的会话也并入末尾，确保跨项目面包屑也能查到祖先标题
    for (const [id, item] of byId.entries()) {
      if (!seenDom.has(id)) domList.push(item)
    }
    return domList
  }

  function navigateToConversation(conversationId: string): void {
    if (!conversationId) return
    if (customNavigate) {
      customNavigate(conversationId)
      return
    }
    probe()
    const href = `/c/${encodeURIComponent(conversationId)}`
    if (router && typeof router.navigate === 'function') {
      try {
        router.navigate({ to: '/c/$cascadeId', params: { cascadeId: conversationId } })
        return
      } catch {
        try {
          router.navigate({ to: href })
          return
        } catch {
          // fallback below
        }
      }
    }

    // 查找原生侧栏行并点击切换
    for (const row of queryAll(doc, HOST_SELECTORS.sidebarRow)) {
      if (isOwnedElement(row)) continue
      if (getRowConversationId(row) === conversationId && isHtmlElement(row)) {
        row.click()
        return
      }
    }

    const link = doc.querySelector(`a[href="${href}"]`)
    if (isHtmlElement(link)) {
      link.click()
      return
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
