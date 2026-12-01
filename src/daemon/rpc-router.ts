import type { ClientStateSnapshot, RpcAction, RpcRequest, RpcResponse } from '../core/types.ts'
import type { ForkService } from './fork-service.ts'
import type { ThreadKitStore } from './store.ts'

export interface RpcRouterDeps {
  readonly store: ThreadKitStore
  readonly forkService: ForkService
  readonly onStateChanged?: (state: ClientStateSnapshot) => void
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
}

/**
 * 强类型渲染层 RPC 调度器（供 `__agyThreadKitCall` 绑定与单元测试调用）。
 */
export function createRpcRouter(deps: RpcRouterDeps) {
  const { store, forkService, onStateChanged } = deps

  async function dispatch(action: RpcAction, params: Record<string, unknown> = {}): Promise<RpcResponse> {
    try {
      let mutatesState = false
      let data: unknown

      switch (action) {
        case 'getState': {
          data = store.getClientState()
          break
        }
        case 'getInheritedHistory': {
          data = await forkService.getInheritedHistory(asString(params.conversationId))
          break
        }
        case 'getConversationTurnsMeta': {
          data = forkService.getConversationTurnsMeta(asString(params.conversationId))
          break
        }
        case 'forkAtTurn': {
          const result = await forkService.forkAtTurn({
            sourceConversationId: asString(params.sourceConversationId),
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
          const cid = asString(params.conversationId)
          const collapsed = store.toggleCollapsed(cid, asBoolean(params.collapsed))
          data = { conversationId: cid, collapsed }
          mutatesState = true
          break
        }
        case 'setCollapseAll': {
          const parentIds = asStringArray(params.parentIds)
          const collapsed = Boolean(params.collapsed)
          store.setCollapseAll(parentIds, collapsed)
          data = { parentIds, collapsed }
          mutatesState = true
          break
        }
        case 'renameConversation': {
          await forkService.renameConversation(asString(params.conversationId), asString(params.title))
          data = { conversationId: asString(params.conversationId), title: asString(params.title) }
          mutatesState = true
          break
        }
        case 'detachBranch': {
          forkService.detachBranch(asString(params.conversationId))
          data = { conversationId: asString(params.conversationId) }
          mutatesState = true
          break
        }
        case 'archiveBranches': {
          const mode = params.mode === 'delete' ? 'delete' : 'archive'
          data = await forkService.archiveBranches(asStringArray(params.conversationIds), mode)
          mutatesState = true
          break
        }
        case 'toggleBookmark': {
          data = store.toggleBookmark({
            conversationId: asString(params.conversationId),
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
        onStateChanged?.(nextState)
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

  async function handleRawPayload(rawPayload: string): Promise<{ id: string; response: RpcResponse }> {
    let req: Partial<RpcRequest>
    try {
      req = JSON.parse(rawPayload) as Partial<RpcRequest>
    } catch {
      return { id: '', response: { ok: false, error: 'Invalid JSON RPC payload' } }
    }
    const id = typeof req.id === 'string' ? req.id : ''
    const action = req.action as RpcAction
    const params = req.params && typeof req.params === 'object' ? req.params : {}
    const response = await dispatch(action, params)
    return { id, response }
  }

  return {
    dispatch,
    handleRawPayload,
  }
}
