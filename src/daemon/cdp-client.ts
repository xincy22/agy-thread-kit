/**
 * 零外部依赖的 Chrome DevTools Protocol (CDP) WebSocket 会话与窗口过滤模块（基于 Node 20+ 原生 WebSocket/fetch）。
 */

export interface CdpTargetInfo {
  readonly id: string
  readonly type: string
  readonly title?: string
  readonly url?: string
  readonly webSocketDebuggerUrl?: string
}

/** 严格过滤仅可注入的 Antigravity 主页面（绝不触碰 devtools、launchpad、plugin iframe 等）。 */
export function isEligibleTarget(target: Partial<CdpTargetInfo> | null | undefined): target is CdpTargetInfo {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false
  const url = String(target.url ?? '').trim()
  const title = String(target.title ?? '').trim()
  if (!url) return false

  const lowUrl = url.toLowerCase()
  if (
    lowUrl.startsWith('devtools://') ||
    lowUrl.startsWith('data:') ||
    lowUrl.startsWith('about:') ||
    lowUrl.startsWith('chrome:') ||
    lowUrl.startsWith('chrome-extension:') ||
    lowUrl.startsWith('edge:') ||
    lowUrl.startsWith('blob:') ||
    lowUrl.startsWith('plugin:')
  ) {
    return false
  }
  if (/^(?:untitled|launchpad)$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(lowUrl)) {
    return false
  }
  if (lowUrl.startsWith('vscode-file://') || lowUrl.startsWith('app://')) {
    if (/(?:processExplorer|issueReporter|sharedProcess|webview|sandbox)/i.test(lowUrl)) {
      return false
    }
    return true
  }
  if (lowUrl.startsWith('file://')) {
    if (/preview(?:-template)?\.html(?:[?#]|$)/i.test(lowUrl)) return false
    return /workbench|antigravity/i.test(lowUrl) && !/\.md(?:[?#]|$)/i.test(lowUrl)
  }

  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i.exec(url)
  if (!m) return false
  const pathname = (m[3] || '/').toLowerCase()
  if (/^\/(?:viewer|sandbox|stream|api|docs)(?:\/|$)/.test(pathname)) return false
  if (/preview(?:-template)?\.html$/i.test(pathname)) return false
  if (/^antigravity(?:\s|$|[-–—|·/])/i.test(title) || /\bantigravity\s+(?:desktop|app|workbench|ide)\b/i.test(title)) {
    return true
  }
  return false
}

export async function listEligiblePages(port: number): Promise<CdpTargetInfo[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2000),
  })
  if (!res.ok) return []
  const targets = (await res.json()) as Array<Partial<CdpTargetInfo>>
  return Array.isArray(targets) ? targets.filter(isEligibleTarget) : []
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class CdpConnection {
  private readonly ws: WebSocket
  private nextId = 1
  private closed = false
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  public onClose: ((reason: string) => void) | null = null

  private markClosed(reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const call of this.pending.values()) {
      clearTimeout(call.timer)
      call.reject(new Error(reason))
    }
    this.pending.clear()
    this.onClose?.(reason)
  }

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (evt) => {
      let msg: {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: unknown
        error?: { message?: string }
      }
      try {
        msg = JSON.parse(String(evt.data)) as typeof msg
      } catch {
        return
      }
      if (msg.method) {
        const set = this.listeners.get(msg.method)
        if (set) {
          for (const cb of set) {
            try {
              cb(msg.params ?? {})
            } catch (err: unknown) {
              console.error(
                `[thread-kit] CDP listener error (${msg.method}):`,
                err instanceof Error ? err.message : String(err),
              )
            }
          }
        }
        return
      }
      if (typeof msg.id === 'number') {
        const call = this.pending.get(msg.id)
        if (!call) return
        this.pending.delete(msg.id)
        clearTimeout(call.timer)
        if (msg.error) {
          call.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        } else {
          call.resolve(msg.result)
        }
      }
    })

    ws.addEventListener('close', () => this.markClosed('CDP socket closed'))
    ws.addEventListener('error', () => this.markClosed('CDP socket error'))
  }

  public static fromWebSocket(ws: WebSocket): CdpConnection {
    return new CdpConnection(ws)
  }

  public static connect(wsUrl: string, timeoutMs = 4000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          // ignore
        }
        reject(new Error('CDP WebSocket connect timeout'))
      }, timeoutMs)

      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve(new CdpConnection(ws))
        },
        { once: true },
      )
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new Error('CDP WebSocket connect failed'))
        },
        { once: true },
      )
    })
  }

  public isClosed(): boolean {
    return this.closed
  }

  public on(method: string, cb: (params: Record<string, unknown>) => void): () => void {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(cb)
    return () => set?.delete(cb)
  }

  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('CDP connection closed'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP call timeout: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err: unknown) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  public async evaluate<T = unknown>(expression: string, timeoutMs = 8000): Promise<T | undefined> {
    const res = await this.send<{
      result?: { value?: T }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    )
    if (res?.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime.evaluate failed'
      throw new Error(msg)
    }
    return res?.result?.value
  }

  public close(): void {
    this.markClosed('CDP connection closed')
    try {
      this.ws.close()
    } catch {
      // ignore
    }
  }
}
