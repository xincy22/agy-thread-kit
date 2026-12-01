import {
  extractHeadTailKey,
  matchMountedResponsesToTurns,
  type MountedResponseProbe,
} from '../core/transcript.ts'
import type { ConversationTurnsMeta } from '../core/types.ts'
import type { UiContext } from './features/types.ts'
import { isOwnedElement } from './host-bridge.ts'
import { HOST_SELECTORS, isAgentResponseStreaming, queryOne } from './selectors.ts'

export interface ResolvedTurnInfo {
  readonly turnIndex: number
  readonly responseHeadHint: string
  readonly responseTailHint: string
  readonly userHint: string
}

interface MetaCacheEntry {
  readonly sig: string
  readonly metaSig: string
  readonly meta: ConversationTurnsMeta
}

interface SyncMemoEntry {
  readonly convView: Element
  readonly activeId: string
  readonly count: number
  readonly firstEl: Element | null
  readonly lastEl: Element | null
  readonly stablePrefixEls: readonly Element[]
  readonly metaSig: string
  readonly at: number
  readonly result: ResolvedTurnInfo[]
}

const META_CACHE_MAX = 24
const FAILED_CACHE_MAX = 32
const RETRY_COOLDOWN_MS = 4000
const MIN_FETCH_INTERVAL_MS = 1500
const SYNC_MEMO_TTL_MS = 30

const metaCache = new Map<string, MetaCacheEntry>()
const inFlightConvIds = new Set<string>()
const lastFetchAt = new Map<string, number>()
const failedUntil = new Map<string, number>()
const deferredSyncTimers = new Map<string, ReturnType<typeof setTimeout>>()
let syncMemo: SyncMemoEntry | null = null

function scheduleDeferredSync(activeId: string, delayMs: number, syncAll: () => void): void {
  if (deferredSyncTimers.has(activeId)) return
  const timer = setTimeout(() => {
    deferredSyncTimers.delete(activeId)
    syncMemo = null
    syncAll()
  }, Math.max(80, delayMs))
  deferredSyncTimers.set(activeId, timer)
}

function clearDeferredSync(activeId: string): void {
  const existing = deferredSyncTimers.get(activeId)
  if (existing !== undefined) {
    clearTimeout(existing)
    deferredSyncTimers.delete(activeId)
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

function buildMetaSig(meta: ConversationTurnsMeta): string {
  const last = meta.turns[meta.turns.length - 1]
  return `${meta.totalTurns}:${last?.turnIndex ?? 0}:${last?.assistantTail.slice(-16) ?? ''}`
}

/** 读取 AI 回复的纯净正文（严格跳过插件注入的操作栏与自有节点）。 */
export function extractCleanResponseText(responseEl: Element): string {
  const textRoot = queryOne(responseEl, HOST_SELECTORS.agentResponseText)
  if (textRoot && !isOwnedElement(textRoot)) {
    const raw = (textRoot.textContent || '').trim()
    if (raw) return raw
  }

  const parts: string[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue)
      return
    }
    if (node.nodeType === 1) {
      const el = node as Element
      if (isOwnedElement(el) || el.classList.contains('atk-turn-bar')) return
      for (let i = 0; i < el.childNodes.length; i++) {
        walk(el.childNodes[i])
      }
    }
  }
  walk(responseEl)
  return parts.join(' ').trim()
}

function extractCleanUserText(userEl: Element): string {
  const content =
    userEl.querySelector('[data-testid="user-message-content"]') ??
    userEl.querySelector('[data-testid="user-message-bubble"]') ??
    userEl
  return (content.textContent || '').trim()
}

function mapPrecedingUserTexts(convView: Element, responses: readonly Element[]): string[] {
  const out = new Array<string>(responses.length).fill('')
  if (responses.length === 0) return out

  const userEls = Array.from(
    convView.querySelectorAll('[data-testid="user-input-step"], [data-testid="user-message-bubble"], .user-bubble'),
  ).filter((el) => !isOwnedElement(el) && !el.closest('.atk-branch-banner'))

  if (userEls.length === 0) return out

  const filteredUsers = userEls.filter(
    (el) => !userEls.some((other) => other !== el && other.contains(el)),
  )

  for (let i = 0; i < responses.length; i++) {
    const resp = responses[i]
    let nearest: Element | null = null
    for (let u = 0; u < filteredUsers.length; u++) {
      const candidate = filteredUsers[u]
      if (typeof candidate.compareDocumentPosition === 'function') {
        const rel = candidate.compareDocumentPosition(resp)
        if (rel & 4) {
          nearest = candidate
        }
      }
    }
    if (nearest) {
      out[i] = extractCleanUserText(nearest)
    }
  }
  return out
}

export function extractResponseHints(
  convView: Element,
  responses: readonly Element[],
  index: number,
): { responseHeadHint: string; responseTailHint: string; userHint: string } {
  const responseEl = responses[index]
  if (!responseEl) {
    return { responseHeadHint: '', responseTailHint: '', userHint: '' }
  }
  const respText = extractCleanResponseText(responseEl)
  const users = mapPrecedingUserTexts(convView, responses)
  return {
    responseHeadHint: respText.slice(0, 180),
    responseTailHint: respText.length > 180 ? respText.slice(-180) : respText,
    userHint: (users[index] || '').slice(0, 180),
  }
}

/**
 * 将当前对话视口内已挂载的 AI 回复列表对齐到真实 1-based 轮次号。
 * - 按 `activeId` 严格去重并节流，且跳过流式输出中的末尾回复变化，杜绝流式 60ms 级 RPC 风暴；
 * - 单次 `sync()` 周期内缓存结果供 `turnFork` 与 `turnBookmarks` 零重复计算共享。
 */
export function resolveMountedResponseTurns(
  ctx: UiContext,
  convView: Element,
  responses: readonly Element[],
): ResolvedTurnInfo[] {
  const m = responses.length
  if (m === 0) return []

  const activeId = ctx.host.getActiveConversationId()
  const now = Date.now()
  if (
    syncMemo &&
    syncMemo.convView === convView &&
    syncMemo.activeId === activeId &&
    syncMemo.count === m &&
    syncMemo.firstEl === responses[0] &&
    syncMemo.lastEl === responses[m - 1] &&
    now - syncMemo.at <= SYNC_MEMO_TTL_MS
  ) {
    return syncMemo.result
  }

  const lastStreaming = isAgentResponseStreaming(responses[m - 1], true, convView, ctx.doc)
  const cachedMetaEntry = activeId ? metaCache.get(activeId) : undefined
  const currentMetaSig = cachedMetaEntry?.metaSig ?? ''

  // M-2：流式输出期间，若已完成前缀回复节点与元数据未变，直接复用已对齐结果，避免每 60ms 全量 DOM 文本提取与 DP
  if (
    lastStreaming &&
    syncMemo &&
    syncMemo.convView === convView &&
    syncMemo.activeId === activeId &&
    syncMemo.count === m &&
    syncMemo.metaSig === currentMetaSig &&
    syncMemo.stablePrefixEls.length === m - 1 &&
    syncMemo.stablePrefixEls.every((el, idx) => el === responses[idx])
  ) {
    return syncMemo.result
  }

  const respTexts = responses.map((el) => extractCleanResponseText(el))
  const userTexts = mapPrecedingUserTexts(convView, responses)
  const probes: MountedResponseProbe[] = respTexts.map((txt, idx) => {
    const ht = extractHeadTailKey(txt)
    const uht = extractHeadTailKey(userTexts[idx] || '')
    return {
      headKey: ht.head,
      tailKey: ht.tail,
      userKey: uht.head,
    }
  })

  let meta: ConversationTurnsMeta | null = null

  if (activeId) {
    // 签名有意排除正在流式吐字的末尾回复，防止流式每帧触发 RPC
    const stableEndIdx = lastStreaming ? m - 2 : m - 1
    const firstKey = probes[0]?.tailKey.slice(-16) || ''
    const stableLastKey = stableEndIdx >= 0 ? probes[stableEndIdx]?.tailKey.slice(-16) || '' : ''
    const domSig = `${stableEndIdx + 1}:${firstKey}:${stableLastKey}`

    const cached = cachedMetaEntry
    if (cached) {
      meta = cached.meta
    }

    const needsFetch = !cached || (!lastStreaming && cached.sig !== domSig)
    const elapsedSinceLast = now - (lastFetchAt.get(activeId) ?? 0)
    const throttled = elapsedSinceLast < MIN_FETCH_INTERVAL_MS
    const inCooldown = now < (failedUntil.get(activeId) ?? 0)

    if (needsFetch && !inCooldown) {
      if (!inFlightConvIds.has(activeId) && !throttled) {
        clearDeferredSync(activeId)
        inFlightConvIds.add(activeId)
        setBounded(lastFetchAt, activeId, now, META_CACHE_MAX)
        void ctx.rpc
          .call<ConversationTurnsMeta>('getConversationTurnsMeta', { conversationId: activeId })
          .then((res) => {
            inFlightConvIds.delete(activeId)
            if (res.ok && res.data && Array.isArray(res.data.turns)) {
              failedUntil.delete(activeId)
              const nextMetaSig = buildMetaSig(res.data)
              const prevMetaSig = metaCache.get(activeId)?.metaSig
              setBounded(
                metaCache,
                activeId,
                { sig: domSig, metaSig: nextMetaSig, meta: res.data },
                META_CACHE_MAX,
              )
              // 仅当元数据确有实质变化时才触发重绘，避免无意义 sync 链
              if (res.data.totalTurns > 0 && nextMetaSig !== prevMetaSig) {
                syncMemo = null
                ctx.syncAll()
              }
            } else {
              setBounded(failedUntil, activeId, Date.now() + RETRY_COOLDOWN_MS, FAILED_CACHE_MAX)
            }
          })
          .catch(() => {
            inFlightConvIds.delete(activeId)
            setBounded(failedUntil, activeId, Date.now() + RETRY_COOLDOWN_MS, FAILED_CACHE_MAX)
          })
      } else {
        // M-1：节流或并发拦截时挂单次尾随补拉定时器，避免流式刚结束或刚向上懒加载后永久停在旧快照
        const waitMs = throttled ? MIN_FETCH_INTERVAL_MS - elapsedSinceLast + 60 : 250
        scheduleDeferredSync(activeId, waitMs, ctx.syncAll)
      }
    }
  }

  const matchedTurns =
    meta && meta.turns.length > 0
      ? matchMountedResponsesToTurns(probes, meta)
      : responses.map((_, idx) => idx + 1)

  const result = responses.map((el, idx) => {
    const turnIndex = matchedTurns[idx] ?? idx + 1
    el.setAttribute('data-atk-resolved-turn', String(turnIndex))
    const respText = respTexts[idx] || ''
    return {
      turnIndex,
      responseHeadHint: respText.slice(0, 180),
      responseTailHint: respText.length > 180 ? respText.slice(-180) : respText,
      userHint: (userTexts[idx] || '').slice(0, 180),
    }
  })

  syncMemo = {
    convView,
    activeId,
    count: m,
    firstEl: responses[0],
    lastEl: responses[m - 1],
    stablePrefixEls: lastStreaming ? responses.slice(0, m - 1) : responses.slice(),
    metaSig: currentMetaSig,
    at: now,
    result,
  }
  return result
}

export function resetTurnResolverCache(): void {
  metaCache.clear()
  inFlightConvIds.clear()
  lastFetchAt.clear()
  failedUntil.clear()
  for (const timer of deferredSyncTimers.values()) {
    clearTimeout(timer)
  }
  deferredSyncTimers.clear()
  syncMemo = null
}
