/**
 * Antigravity Thread Kit 跨平台守护进程主入口（Windows / macOS / Linux）。
 *
 * 职责：
 * - 发现本机 Antigravity `DevToolsActivePort` 并附着至符合条件的主页面；
 * - 注册顶层 frame 隔离的 `__agyThreadKitCall` 绑定并注入 `scripts/ui-bundle.js`；
 * - 实时检测全局 `config.json` 启停状态，被禁用时优雅卸载已注入 UI 并停机；
 * - 响应 `SIGINT` / `SIGTERM` 完成无残留清理后退出。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ClientStateSnapshot } from '../core/types.ts'
import { CdpConnection, listEligiblePages } from './cdp-client.ts'
import { ConversationServiceClient } from './conversation-api.ts'
import { ForkService } from './fork-service.ts'
import {
  discoverDevToolsPort,
  isPluginEnabledInConfig,
  PLUGIN_DIR_NAME,
  resolveAppDataDir,
  resolveCandidateAppDataDirs,
  resolveDaemonDataDir,
  resolveGlobalConfigPath,
} from './platform.ts'
import { createRpcRouter } from './rpc-router.ts'
import { ThreadKitStore } from './store.ts'

const BINDING_NAME = '__agyThreadKitCall'
const POLL_INTERVAL_MS = 2500
const PRUNE_INTERVAL_MS = 30_000

interface AttachedPage {
  readonly targetId: string
  readonly conn: CdpConnection
  mainFrameId: string | null
  mainContextIds: Set<number>
  newDocScriptId: string | null
}

function resolveUiBundlePath(): string {
  const pluginRoot = process.env.PLUGIN_ROOT?.trim()
  const selfDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    pluginRoot ? path.join(pluginRoot, 'scripts', 'ui-bundle.js') : '',
    path.join(selfDir, 'ui-bundle.js'),
    path.resolve(selfDir, '..', 'scripts', 'ui-bundle.js'),
    path.resolve(selfDir, '..', '..', 'scripts', 'ui-bundle.js'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function readUiBundleWithSig(): { code: string; sig: string } {
  const bundlePath = resolveUiBundlePath()
  const stat = fs.statSync(bundlePath)
  const sig = `${bundlePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`
  return { code: fs.readFileSync(bundlePath, 'utf8'), sig }
}

function getUiBundleSigSafe(): string {
  try {
    const bundlePath = resolveUiBundlePath()
    const stat = fs.statSync(bundlePath)
    return `${bundlePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`
  } catch {
    return ''
  }
}

function serializeForEval(value: unknown): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => {
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

function buildInjectPayload(uiBundleCode: string, initialState: ClientStateSnapshot): string {
  return `${uiBundleCode}\n;window.__agyThreadKit?.setInitialState?.(${serializeForEval(initialState)});window.__agyThreadKit?.sync?.();`
}

export class ThreadKitDaemon {
  private readonly store: ThreadKitStore
  private readonly forkService: ForkService
  private readonly router: ReturnType<typeof createRpcRouter>
  private readonly configPath: string
  private readonly attached = new Map<string, AttachedPage>()
  private readonly api: ConversationServiceClient
  private uiBundleCode = ''
  private uiBundleSig = ''
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private stopped = false
  private lastLogStatus = ''
  private lastPruneAt = 0

  constructor() {
    const dataDir = resolveDaemonDataDir()
    const appDataDir = resolveAppDataDir()
    const appDataDirs = resolveCandidateAppDataDirs()
    this.configPath = resolveGlobalConfigPath()
    this.store = new ThreadKitStore(dataDir)
    this.api = new ConversationServiceClient()
    this.forkService = new ForkService({ store: this.store, api: this.api, appDataDir, appDataDirs })
    this.router = createRpcRouter({
      store: this.store,
      forkService: this.forkService,
      onStateChanged: (nextState) => {
        void this.broadcastState(nextState)
      },
    })
  }

  private logOnce(key: string, message: string): void {
    if (this.lastLogStatus === key) return
    this.lastLogStatus = key
    console.log(`[thread-kit] ${message}`)
  }

  private async refreshNewDocumentScript(entry: AttachedPage, state: ClientStateSnapshot): Promise<void> {
    if (!this.uiBundleCode || entry.conn.isClosed()) return
    const prevId = entry.newDocScriptId
    const scriptSource = buildInjectPayload(this.uiBundleCode, state)
    const added = await entry.conn
      .send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: scriptSource,
      })
      .catch(() => null)
    if (added?.identifier) {
      entry.newDocScriptId = added.identifier
      if (prevId && prevId !== added.identifier) {
        await entry.conn
          .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: prevId })
          .catch(() => {})
      }
    }
  }

  private async broadcastState(state: ClientStateSnapshot): Promise<void> {
    const expr = `window.__agyThreadKit?.applyState?.(${serializeForEval(state)});`
    for (const entry of this.attached.values()) {
      await entry.conn.evaluate(expr).catch(() => {})
      await this.refreshNewDocumentScript(entry, state)
    }
  }

  private async attachPage(targetId: string, wsUrl: string): Promise<void> {
    if (this.attached.has(targetId) || this.stopped) return
    const conn = await CdpConnection.connect(wsUrl)
    const entry: AttachedPage = {
      targetId,
      conn,
      mainFrameId: null,
      mainContextIds: new Set<number>(),
      newDocScriptId: null,
    }
    this.attached.set(targetId, entry)

    conn.onClose = () => {
      this.attached.delete(targetId)
    }

    conn.on('Runtime.executionContextCreated', (params) => {
      const ctx = params.context as
        | { id?: number; auxData?: { isDefault?: boolean; frameId?: string } }
        | undefined
      if (
        typeof ctx?.id === 'number' &&
        ctx.auxData?.isDefault &&
        (!entry.mainFrameId || ctx.auxData.frameId === entry.mainFrameId)
      ) {
        entry.mainContextIds.add(ctx.id)
      }
    })

    conn.on('Runtime.executionContextDestroyed', (params) => {
      if (typeof params.executionContextId === 'number') {
        entry.mainContextIds.delete(params.executionContextId)
      }
    })

    conn.on('Runtime.executionContextsCleared', () => {
      entry.mainContextIds.clear()
    })

    conn.on('Runtime.bindingCalled', (params) => {
      if (params.name !== BINDING_NAME) return
      // 主 frame 隔离校验：拒绝来自子 iframe 的 RPC 调用
      const ctxId = typeof params.executionContextId === 'number' ? params.executionContextId : -1
      if (entry.mainContextIds.size > 0 && !entry.mainContextIds.has(ctxId)) {
        return
      }
      const payload = typeof params.payload === 'string' ? params.payload : ''
      void this.router.handleRawPayload(payload).then(({ id, response }) => {
        const expr = `window.__agyThreadKitResolveRpc?.(${serializeForEval(id)}, ${serializeForEval(response)});`
        return conn.evaluate(expr).catch(() => {})
      })
    })

    try {
      await conn.send('Page.enable')
      try {
        // 必须在 Runtime.enable 之前拿到主 frameId，防止初始化期子 iframe 上下文混入 mainContextIds
        const tree = await conn.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
        if (tree?.frameTree?.frame?.id) {
          entry.mainFrameId = tree.frameTree.frame.id
        }
      } catch {
        // ignore if unavailable
      }
      await conn.send('Runtime.enable')

      await conn.send('Runtime.addBinding', { name: BINDING_NAME })
      const scriptSource = buildInjectPayload(this.uiBundleCode, this.store.getClientState())
      const added = await conn
        .send<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
          source: scriptSource,
        })
        .catch(() => null)
      entry.newDocScriptId = added?.identifier ?? null
      await conn.evaluate(scriptSource).catch(() => {})
    } catch (err: unknown) {
      this.attached.delete(targetId)
      conn.close()
      throw err
    }
  }

  private async teardownPage(entry: AttachedPage): Promise<void> {
    try {
      if (entry.newDocScriptId) {
        await entry.conn
          .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId })
          .catch(() => {})
      }
      await entry.conn.evaluate('window.__agyThreadKit?.destroy?.();').catch(() => {})
    } finally {
      entry.conn.close()
      this.attached.delete(entry.targetId)
    }
  }

  private async teardownAll(): Promise<void> {
    const entries = [...this.attached.values()]
    await Promise.all(entries.map((e) => this.teardownPage(e)))
  }

  public async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      if (!isPluginEnabledInConfig(this.configPath, PLUGIN_DIR_NAME)) {
        this.logOnce('disabled', 'plugin disabled in config.json; detaching injected UI')
        await this.teardownAll()
        return
      }

      const latestSig = getUiBundleSigSafe()
      const bundleChanged = Boolean(this.uiBundleCode && latestSig && latestSig !== this.uiBundleSig)
      if (!this.uiBundleCode || bundleChanged) {
        const loaded = readUiBundleWithSig()
        this.uiBundleCode = loaded.code
        this.uiBundleSig = loaded.sig
        if (bundleChanged && this.attached.size > 0) {
          const state = this.store.getClientState()
          const scriptSource = buildInjectPayload(this.uiBundleCode, state)
          for (const entry of this.attached.values()) {
            await this.refreshNewDocumentScript(entry, state)
            await entry.conn.evaluate(scriptSource).catch(() => {})
          }
          console.log('[thread-kit] hot-reloaded updated ui-bundle.js into attached page(s)')
        }
      }

      const found = discoverDevToolsPort()
      if (!found) {
        this.logOnce('no-cdp', 'waiting for Antigravity DevToolsActivePort...')
        return
      }

      const pages = await listEligiblePages(found.port).catch(() => [])
      const liveIds = new Set(pages.map((p) => p.id))

      for (const [id, entry] of this.attached.entries()) {
        if (!liveIds.has(id) || entry.conn.isClosed()) {
          this.attached.delete(id)
          entry.conn.close()
        }
      }

      for (const page of pages) {
        if (!this.attached.has(page.id) && page.webSocketDebuggerUrl) {
          await this.attachPage(page.id, page.webSocketDebuggerUrl).catch((err) => {
            console.error(
              `[thread-kit] attachPage(${page.id}) failed:`,
              err instanceof Error ? err.message : String(err),
            )
          })
        }
      }
      if (this.attached.size > 0) {
        this.logOnce(
          `attached:${found.port}:${this.attached.size}`,
          `attached ${this.attached.size} page(s) via CDP port ${found.port} (ConversationService ${this.api.isConfigured() ? 'ready' : 'env-missing'})`,
        )
      }

      const now = Date.now()
      if (this.api.isConfigured() && now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now
        const pruned = await this.forkService.pruneDeletedConversations().catch(() => [])
        if (pruned.length > 0) {
          await this.broadcastState(this.store.getClientState())
        }
      }
    } finally {
      this.ticking = false
    }
  }

  public start(): void {
    void this.tick()
    this.pollTimer = setInterval(() => {
      void this.tick()
    }, POLL_INTERVAL_MS)
  }

  public async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    await this.teardownAll()
  }
}

export function isDaemonMainEntry(argv1: string | undefined): boolean {
  if (!argv1) return false
  return /[\\/](?:daemon|main)\.m?js$/i.test(argv1)
}

if (typeof process !== 'undefined' && isDaemonMainEntry(process.argv[1])) {
  const daemon = new ThreadKitDaemon()
  const shutdown = (): void => {
    void daemon.stop().finally(() => {
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  daemon.start()
}
