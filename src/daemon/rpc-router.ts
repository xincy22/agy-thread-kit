import {
  isSafeConversationId,
  type ClientStateSnapshot,
  type RpcAction,
  type RpcRequest,
  type RpcResponse,
} from '../core/types.ts'
import type { ForkService } from './fork-service.ts'
import type { ThreadKitStore } from './store.ts'

export interface RpcRouterDeps {
  readonly store: ThreadKitStore
  readonly forkService: ForkService
  readonly onStateChanged?: (state: ClientStateSnapshot, originId?: string) => void
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function requireSafeId(v: unknown, fieldName: string): string {
  const raw = asString(v)
  if (!isSafeConversationId(raw)) {
    throw new Error(`Invalid ${fieldName}`)
  }
  return raw
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function requireSafeIdArray(
  v: unknown,
  fieldName: string,
  options: { allowEmpty?: boolean } = {},
): string[] {
  if (!Array.isArray(v)) {
    throw new Error(`Invalid ${fieldName}`)
  }
  const out: string[] = []
  for (const item of v) {
    const raw = asString(item)
    if (!isSafeConversationId(raw)) {
      throw new Error(`Invalid ${fieldName}`)
    }
    out.push(raw)
  }
  if (!options.allowEmpty && out.length === 0) {
    throw new Error(`Invalid ${fieldName}`)
  }
  return out
}

/**
 * 强类型渲染层 RPC 调度器（供 `__agyThreadKitCall` 绑定与单元测试调用）。
 * 入口统一对所有会话 ID 强制校验合法字符集，杜绝路径穿越与非法注入。
 */
export function createRpcRouter(deps: RpcRouterDeps) {
  const { store, forkService, onStateChanged } = deps

  async function dispatch(
    action: RpcAction,
    params: Record<string, unknown> = {},
    originId?: string,
  ): Promise<RpcResponse> {
    try {
      let mutatesState = false
      let data: unknown

      switch (action) {
        case 'getState': {
          data = store.getClientState()
          break
        }
        case 'getConversationTurnsMeta': {
          data = forkService.getConversationTurnsMeta(requireSafeId(params.conversationId, 'conversationId'))
          break
        }
        case 'forkAtTurn': {
          const result = await forkService.forkAtTurn({
            sourceConversationId: requireSafeId(params.sourceConversationId, 'sourceConversationId'),
            turnIndex: asNumber(params.turnIndex),
            responseHeadHint: asString(params.responseHeadHint) || undefined,
            responseTailHint: asString(params.responseTailHint) || undefined,
            userHint: asString(params.userHint) || undefined,
            customTitle: asString(params.customTitle) || undefined,
            sourceTitleHint: asString(params.sourceTitleHint) || undefined,
            projectIdHint: asString(params.projectIdHint) || undefined,
          })
          data = result
          mutatesState = true
          break
        }
        case 'toggleCollapse': {
          const cid = requireSafeId(params.conversationId, 'conversationId')
          const collapsed = store.toggleCollapsed(cid, asBoolean(params.collapsed))
          data = { conversationId: cid, collapsed }
          mutatesState = true
          break
        }
        case 'setCollapseAll': {
          const parentIds = requireSafeIdArray(params.parentIds, 'parentIds', { allowEmpty: true })
          const collapsed = Boolean(params.collapsed)
          store.setCollapseAll(parentIds, collapsed)
          data = { parentIds, collapsed }
          mutatesState = true
          break
        }
        case 'renameConversation': {
          const cid = requireSafeId(params.conversationId, 'conversationId')
          const rawTitle = asString(params.title)
          const finalTitle = rawTitle.slice(0, 120)
          await forkService.renameConversation(cid, finalTitle)
          data = { conversationId: cid, title: finalTitle }
          mutatesState = true
          break
        }
        case 'detachBranch': {
          const cid = requireSafeId(params.conversationId, 'conversationId')
          forkService.detachBranch(cid)
          data = { conversationId: cid }
          mutatesState = true
          break
        }
        case 'archiveBranches': {
          const mode = params.mode === 'delete' ? 'delete' : 'archive'
          const ids = requireSafeIdArray(params.conversationIds, 'conversationIds')
          data = await forkService.archiveBranches(ids, mode)
          mutatesState = true
          break
        }
        case 'toggleBookmark': {
          data = store.toggleBookmark({
            conversationId: requireSafeId(params.conversationId, 'conversationId'),
            turnIndex: asNumber(params.turnIndex) ?? 0,
            label: asString(params.label) || undefined,
            excerpt: asString(params.excerpt) || undefined,
          })
          mutatesState = true
          break
        }
        case 'updateSettings': {
          data = store.updateSettings(params.patch)
          mutatesState = true
          break
        }
        default: {
          return { ok: false, error: `Unknown RPC action: ${String(action)}` }
        }
      }

      const nextState = store.getClientState()
      if (mutatesState) {
        onStateChanged?.(nextState, originId)
      }
      return { ok: true, data, state: nextState }
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        state: store.getClientState(),
      }
    }
  }

  async function handleRawPayload(
    rawPayload: string,
    originId?: string,
  ): Promise<{ id: string; response: RpcResponse }> {
    let req: Partial<RpcRequest>
    try {
      req = JSON.parse(rawPayload) as Partial<RpcRequest>
    } catch {
      return { id: '', response: { ok: false, error: 'Invalid JSON RPC payload' } }
    }
    const id = typeof req.id === 'string' ? req.id : ''
    const action = req.action as RpcAction
    const params = req.params && typeof req.params === 'object' ? req.params : {}
    const response = await dispatch(action, params, originId)
    return { id, response }
  }

  return {
    dispatch,
    handleRawPayload,
  }
}
