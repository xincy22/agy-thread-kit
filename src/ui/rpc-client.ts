import type { RpcAction, RpcResponse } from '../core/types.ts'

export type RpcTransport = (action: RpcAction, params?: Record<string, unknown>) => Promise<RpcResponse>

interface PendingRpc {
  resolve: (res: RpcResponse) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RpcClient {
  call: <T = unknown>(action: RpcAction, params?: Record<string, unknown>) => Promise<RpcResponse<T>>
  setTransport: (transport: RpcTransport | null) => void
  destroy: () => void
}

/**
 * 创建通过 CDP `Runtime.addBinding` (`window.__agyThreadKitCall`) 通信的 Promise RPC 客户端。
 * 预览模式或测试中可通过 `setTransport` 替换为内存实现。
 */
export function createRpcClient(win: Window): RpcClient {
  const pending = new Map<string, PendingRpc>()
  let seq = 1
  let customTransport: RpcTransport | null = null

  const w = win as unknown as Record<string, unknown>
  w.__agyThreadKitResolveRpc = (id: string, response: RpcResponse) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(response)
  }
  // 供守护进程在 CDP 事件乱序时通过顶层 Runtime.evaluate 自愈核验请求确由顶层主 frame 发起
  w.__agyThreadKitHasPendingRpc = (id: string): boolean => typeof id === 'string' && pending.has(id)

  async function call<T = unknown>(
    action: RpcAction,
    params: Record<string, unknown> = {},
  ): Promise<RpcResponse<T>> {
    if (customTransport) {
      return (await customTransport(action, params)) as RpcResponse<T>
    }
    const bridge = w.__agyThreadKitCall
    if (typeof bridge !== 'function') {
      return { ok: false, error: 'Thread Kit daemon bridge is not connected' }
    }

    const id = `atk-${Date.now().toString(36)}-${seq++}`
    const timeoutMs = action === 'forkAtTurn' ? 25_000 : 15_000
    return new Promise<RpcResponse<T>>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve({ ok: false, error: `RPC timeout (${action})` })
      }, timeoutMs)

      pending.set(id, {
        resolve: resolve as (res: RpcResponse) => void,
        timer,
      })

      try {
        ;(bridge as (payload: string) => void)(JSON.stringify({ id, action, params }))
      } catch (err: unknown) {
        pending.delete(id)
        clearTimeout(timer)
        resolve({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
  }

  function setTransport(transport: RpcTransport | null): void {
    customTransport = transport
  }

  function destroy(): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: 'RPC client destroyed' })
    }
    pending.clear()
    delete w.__agyThreadKitResolveRpc
    delete w.__agyThreadKitHasPendingRpc
  }

  return { call, setTransport, destroy }
}
