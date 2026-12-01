import {
  extractHeadTailKey,
  matchMountedResponsesToTurns,
  type MountedResponseProbe,
} from '../core/transcript.ts'
import type { ConversationTurnsMeta } from '../core/types.ts'
import type { UiContext } from './features/types.ts'
import { isOwnedElement } from './host-bridge.ts'
import { HOST_SELECTORS, queryOne } from './selectors.ts'

export interface ResolvedTurnInfo {
  readonly turnIndex: number
  readonly responseHeadHint: string
  readonly responseTailHint: string
  readonly userHint: string
}

const metaCache = new Map<string, { sig: string; meta: ConversationTurnsMeta }>()
const inFlightKeys = new Set<string>()
const failedUntil = new Map<string, number>()
const RETRY_COOLDOWN_MS = 4000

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

/**
 * 为每个已挂载的 AI 回复找到紧邻其前面的用户消息文本（基于 DOM 文档顺序，兼容虚拟化切片）。
 */
function mapPrecedingUserTexts(convView: Element, responses: readonly Element[]): string[] {
  const out = new Array<string>(responses.length).fill('')
  if (responses.length === 0) return out

  const userEls = Array.from(
    convView.querySelectorAll('[data-testid="user-input-step"], [data-testid="user-message-bubble"], .user-bubble'),
  ).filter((el) => !isOwnedElement(el) && !el.closest('.atk-branch-history'))

  if (userEls.length === 0) return out

  // 去重：若 user-input-step 内部包含 user-message-bubble，保留外层 step 节点
  const filteredUsers = userEls.filter(
    (el) => !userEls.some((other) => other !== el && other.contains(el)),
  )

  for (let i = 0; i < responses.length; i++) {
    const resp = responses[i]
    let nearest: Element | null = null
    for (let u = 0; u < filteredUsers.length; u++) {
      const candidate = filteredUsers[u]
      // DOCUMENT_POSITION_FOLLOWING (4): resp 在 candidate 之后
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
 * 将当前对话视口内已挂载的 AI 回复列表对齐到 `transcript.jsonl` 中的真实 1-based 轮次号。
 * 当长对话触发懒加载/虚拟化（例如仅渲染最后 2 轮，但实际已有 38 轮）时，自动向守护进程拉取全量指纹完成对齐。
 */
export function resolveMountedResponseTurns(
  ctx: UiContext,
  convView: Element,
  responses: readonly Element[],
): ResolvedTurnInfo[] {
  const m = responses.length
  if (m === 0) return []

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

  const activeId = ctx.host.getActiveConversationId()
  let meta: ConversationTurnsMeta | null = null

  if (activeId) {
    const firstKey = probes[0]?.tailKey.slice(-16) || ''
    const lastKey = probes[m - 1]?.tailKey.slice(-16) || ''
    const domSig = `${m}:${firstKey}:${lastKey}:${respTexts[m - 1]?.length ?? 0}`
    const cached = metaCache.get(activeId)
    if (cached) {
      meta = cached.meta
    }

    const reqKey = `${activeId}|${domSig}`
    const needsFetch = !cached || cached.sig !== domSig
    if (needsFetch && !inFlightKeys.has(reqKey) && Date.now() >= (failedUntil.get(reqKey) ?? 0)) {
      inFlightKeys.add(reqKey)
      void ctx.rpc
        .call<ConversationTurnsMeta>('getConversationTurnsMeta', { conversationId: activeId })
        .then((res) => {
          inFlightKeys.delete(reqKey)
          if (res.ok && res.data && Array.isArray(res.data.turns)) {
            failedUntil.delete(reqKey)
            metaCache.set(activeId, { sig: domSig, meta: res.data })
            if (res.data.totalTurns > 0) {
              ctx.syncAll()
            }
          } else {
            failedUntil.set(reqKey, Date.now() + RETRY_COOLDOWN_MS)
          }
        })
        .catch(() => {
          inFlightKeys.delete(reqKey)
          failedUntil.set(reqKey, Date.now() + RETRY_COOLDOWN_MS)
        })
    }
  }

  const matchedTurns =
    meta && meta.turns.length > 0
      ? matchMountedResponsesToTurns(probes, meta)
      : responses.map((_, idx) => idx + 1)

  return responses.map((el, idx) => {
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
}

export function resetTurnResolverCache(): void {
  metaCache.clear()
  inFlightKeys.clear()
  failedUntil.clear()
}
