/**
 * Antigravity Thread Kit 跨平台守护进程主入口（Windows / macOS / Linux）。
 *
 * 职责：
 * - 发现本机 Antigravity `DevToolsActivePort` 并附着至符合条件的主页面；
 * - 注册顶层主 frame 严格 Fail-Closed 隔离的 `__agyThreadKitCall` 绑定并注入 `scripts/ui-bundle.js`；
 * - 从 `PLUGIN_ROOT` 动态推导插件安装目录名，检测全局 `config.json` 启停状态并在禁用时自动卸载；
 * - 复用官方 `ConversationService` `tags` 自动同步/自愈父子血缘，并后台非阻塞清理已删除的 404 幽灵记录。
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
  resolveAppDataDir,
  resolveCandidateAppDataDirs,
  resolveDaemonDataDir,
  resolveGlobalConfigPath,
  resolvePluginDirName,
} from './platform.ts'
import { createRpcRouter } from './rpc-router.ts'
import { ThreadKitStore } from './store.ts'

const BINDING_NAME = '__agyThreadKitCall'
const POLL_INTERVAL_MS = 2500
const PRUNE_INTERVAL_MS = 30_000

export interface AttachedPage {
  readonly targetId: string
  readonly conn: CdpConnection
  mainFrameId: string | null
  mainContextIds: Set<number>
  newDocScriptId: string | null
  refreshChain: Promise<void>
}

/**
 * 顶层主 frame 严格 Fail-Closed 隔离校验：
 * 仅当已明确识别主 frameId 且调用来源 executionContextId 确属于该主 frame 默认上下文时才放行 RPC。
 */
export function isMainContextAllowed(
  entry: Pick<AttachedPage, 'mainFrameId' | 'mainContextIds'>,
  executionContextId: unknown,
): boolean {
  if (!entry.mainFrameId || typeof executionContextId !== 'number') return false
  return entry.mainContextIds.has(executionContextId)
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

export function serializeForEval(value: unknown): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => {
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

function buildInjectPayload(uiBundleCode: string, initialState: ClientStateSnapshot): string {
  return `${uiBundleCode}\n;window.__agyThreadKit?.setInitialState?.(${serializeForEval(initialState)});window.__agyThreadKit?.sync?.();`
}

/**
 * 串行化刷新页面新文档注入脚本，防止并发覆盖导致旧 `Page.addScriptToEvaluateOnNewDocument` 句柄泄漏。
 */
export function enqueueNewDocumentScriptRefresh(
  entry: Pick<AttachedPage, 'conn' | 'newDocScriptId' | 'refreshChain'>,
  scriptSource: string,
): Promise<void> {
  const next = entry.refreshChain
    .catch(() => {})
    .then(async () => {
      if (!scriptSource || entry.conn.isClosed()) return
      const prevId = entry.newDocScriptId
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
    })
  entry.refreshChain = next
  return next
}

export class ThreadKitDaemon {
  private readonly store: ThreadKitStore
  private readonly forkService: ForkService
  private readonly router: ReturnType<typeof createRpcRouter>
  private readonly configPath: string
  private readonly pluginDirName: string
  private readonly attached = new Map<string, AttachedPage>()
  private readonly api: ConversationServiceClient
  private uiBundleCode = ''
  private uiBundleSig = ''
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private ticking = false
  private syncingHost = false
  private stopped = false
  private lastLogStatus = ''
  private lastPruneAt = 0

  constructor() {
    const dataDir = resolveDaemonDataDir()
    const appDataDir = resolveAppDataDir()
    const appDataDirs = resolveCandidateAppDataDirs()
    this.configPath = resolveGlobalConfigPath()
    this.pluginDirName = resolvePluginDirName()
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

  private async broadcastState(state: ClientStateSnapshot): Promise<void> {
    // 仅实时推送紧凑状态快照（重载后由 entry.ts 主动拉取 getState），不再重复上传整份 ui-bundle.js
    const expr = `window.__agyThreadKit?.applyState?.(${serializeForEval(state)});`
    for (const entry of this.attached.values()) {
      await entry.conn.evaluate(expr).catch(() => {})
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
      refreshChain: Promise.resolve(),
    }
    this.attached.set(targetId, entry)

    conn.onClose = () => {
      this.attached.delete(targetId)
    }

    conn.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { id?: string; parentId?: string } | undefined
      if (frame?.id && !frame.parentId) {
        entry.mainFrameId = frame.id
      }
    })

    conn.on('Runtime.executionContextCreated', (params) => {
      const ctx = params.context as
        | { id?: number; auxData?: { isDefault?: boolean; frameId?: string } }
        | undefined
      if (
        typeof ctx?.id === 'number' &&
        ctx.auxData?.isDefault &&
        entry.mainFrameId &&
        ctx.auxData.frameId === entry.mainFrameId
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
      // 主 frame 严格 Fail-Closed 隔离校验：未确认属于主 frame 默认上下文的调用一律拒绝
      if (!isMainContextAllowed(entry, params.executionContextId)) {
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
      const tree = await conn.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
      if (!tree?.frameTree?.frame?.id) {
        throw new Error('Unable to resolve main frameId')
      }
      entry.mainFrameId = tree.frameTree.frame.id
      await conn.send('Runtime.enable')
      await conn.send('Runtime.addBinding', { name: BINDING_NAME })

      const scriptSource = buildInjectPayload(this.uiBundleCode, this.store.getClientState())
      await enqueueNewDocumentScriptRefresh(entry, scriptSource)
      await conn.evaluate(scriptSource).catch(() => {})
    } catch (err: unknown) {
      this.attached.delete(targetId)
      conn.close()
      throw err
    }
  }

  private async teardownPage(entry: AttachedPage): Promise<void> {
    try {
      await entry.refreshChain.catch(() => {})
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

  private triggerBackgroundHostSync(): void {
    if (this.syncingHost || this.stopped || !this.api.isConfigured()) return
    this.syncingHost = true
    void (async () => {
      try {
        const restored = await this.forkService.syncLineageFromHost().catch(() => 0)
        const pruned = await this.forkService.pruneDeletedConversations().catch(() => [])
        if ((restored > 0 || pruned.length > 0) && !this.stopped) {
          await this.broadcastState(this.store.getClientState())
        }
      } finally {
        this.syncingHost = false
      }
    })()
  }

  public async tick(): Promise<void> {
    if (this.ticking || this.stopped) return
    this.ticking = true
    try {
      if (!isPluginEnabledInConfig(this.configPath, this.pluginDirName)) {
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
            await enqueueNewDocumentScriptRefresh(entry, scriptSource)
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
        this.triggerBackgroundHostSync()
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
