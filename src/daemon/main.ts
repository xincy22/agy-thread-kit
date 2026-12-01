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
import {
  CdpConnection,
  isCandidateLocalhostTarget,
  isEligibleTarget,
  listPageTargets,
} from './cdp-client.ts'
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
const PRUNE_INTERVAL_MS = 120_000
const SELF_UPGRADE_GRACE_MS = 10_000
const REJECTED_TARGET_COOLDOWN_MS = 15_000

export interface AttachedPage {
  readonly targetId: string
  readonly conn: CdpConnection
  mainFrameId: string | null
  defaultContextFrameById: Map<number, string>
  allContextFrameById: Map<number, string>
  verifiedMainContextIds: Set<number>
  newDocScriptId: string | null
  refreshChain: Promise<void>
}

/**
 * 顶层主 frame 严格 Fail-Closed 隔离校验（顺序无关）：
 * 仅当 `executionContextId` 已通过顶层校验缓存，或确属于当前 `mainFrameId` 的默认上下文时快速放行。
 */
export function isMainContextAllowed(
  entry: Pick<AttachedPage, 'mainFrameId' | 'defaultContextFrameById' | 'verifiedMainContextIds'>,
  executionContextId: unknown,
): boolean {
  if (typeof executionContextId !== 'number') return false
  if (entry.verifiedMainContextIds.has(executionContextId)) return true
  if (!entry.mainFrameId) return false
  return entry.defaultContextFrameById.get(executionContextId) === entry.mainFrameId
}

/**
 * 带自愈能力的 Fail-Closed 校验：
 * 1. 先走 O(1) `isMainContextAllowed`；
 * 2. 若未命中（如启动/跨进程导航事件乱序或 Electron `auxData` 缺省），先重同步 `Page.getFrameTree`；
 * 3. 若已知属于非主 frame 的子 iframe，直接硬拒绝；
 * 4. 否则通过仅在顶层主 frame 执行的 `Runtime.evaluate` 核验该 `reqId` 是否确由顶层 `RpcClient` 发起，
 *    核验通过则缓存 `executionContextId`，核验不通过严格 Fail-Closed 拒绝。
 */
export async function verifyMainContext(
  entry: Pick<
    AttachedPage,
    'conn' | 'mainFrameId' | 'defaultContextFrameById' | 'allContextFrameById' | 'verifiedMainContextIds'
  >,
  executionContextId: unknown,
  reqId: string,
): Promise<boolean> {
  if (isMainContextAllowed(entry, executionContextId)) return true
  if (typeof executionContextId !== 'number' || entry.conn.isClosed()) return false

  // 1. 刷新一次主 frameId，处理跨进程导航中 frameNavigated 晚于 executionContextCreated 到达的乱序竞态
  const tree = await entry.conn
    .send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree', {}, 3000)
    .catch(() => null)
  if (tree?.frameTree?.frame?.id) {
    entry.mainFrameId = tree.frameTree.frame.id
    if (isMainContextAllowed(entry, executionContextId)) {
      return true
    }
  }

  // 2. 若上下文明确登记在某个子 iframe 上，直接硬拒绝
  const knownFrameId = entry.allContextFrameById.get(executionContextId)
  if (knownFrameId && entry.mainFrameId && knownFrameId !== entry.mainFrameId) {
    return false
  }

  // 3. 当 CDP 事件遗漏或 Electron 未标 isDefault 时，利用仅作用于顶层主 frame 的 Runtime.evaluate 核验请求归属
  if (!reqId) return false
  const confirmed = await entry.conn
    .evaluate<boolean>(
      `Boolean(window.__agyThreadKitHasPendingRpc?.(${serializeForEval(reqId)}))`,
      3000,
    )
    .catch(() => false)
  if (confirmed === true) {
    entry.verifiedMainContextIds.add(executionContextId)
    return true
  }
  return false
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

function getFileSigSafe(filePath: string): string {
  try {
    if (!filePath) return ''
    const stat = fs.statSync(filePath)
    return `${filePath}:${stat.size}:${Math.floor(stat.mtimeMs)}`
  } catch {
    return ''
  }
}

function getUiBundleSigSafe(): string {
  try {
    return getFileSigSafe(resolveUiBundlePath())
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

/**
 * 清理已真正关闭的 CDP 页面连接：
 * - 当 `allLivePageIds === null`（`/json/list` 瞬时网络/超时失败）时，仅清理已关闭的 socket，绝不误杀存活连接；
 * - 当已附着页面仅仅更改了 `document.title` 或路由时，因为仍在 `allLivePageIds` 中，绝不会中途断连导致僵尸 UI 报 `RPC timeout`。
 */
export function pruneAttachedEntries(
  attached: Map<string, Pick<AttachedPage, 'conn'>>,
  allLivePageIds: ReadonlySet<string> | null,
): string[] {
  const removed: string[] = []
  for (const [id, entry] of attached.entries()) {
    const closed = entry.conn.isClosed()
    const gone = allLivePageIds !== null && !allLivePageIds.has(id)
    if (closed || gone) {
      attached.delete(id)
      if (!closed) {
        entry.conn.close()
      }
      removed.push(id)
    }
  }
  return removed
}

export class ThreadKitDaemon {
  private readonly store: ThreadKitStore
  private readonly forkService: ForkService
  private readonly router: ReturnType<typeof createRpcRouter>
  private readonly configPath: string
  private readonly pluginDirName: string
  private readonly attached = new Map<string, AttachedPage>()
  private readonly rejectedTargetCooldown = new Map<string, { url: string; until: number }>()
  private readonly api: ConversationServiceClient
  private readonly selfScriptPath: string
  private readonly selfScriptSig: string
  private readonly startedAt = Date.now()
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
    this.selfScriptPath = fileURLToPath(import.meta.url)
    this.selfScriptSig = getFileSigSafe(this.selfScriptPath)
    this.store = new ThreadKitStore(dataDir)
    this.store.cleanupLegacySnapshots()
    this.api = new ConversationServiceClient()
    this.forkService = new ForkService({ store: this.store, api: this.api, appDataDir, appDataDirs })
    this.router = createRpcRouter({
      store: this.store,
      forkService: this.forkService,
      onStateChanged: (nextState, originId) => {
        // RPC 发起页会直接从响应里拿到 state，仅向其余附着窗口广播，消除单窗口双次重绘
        void this.broadcastState(nextState, originId ?? null)
      },
    })
  }

  private logOnce(key: string, message: string): void {
    if (this.lastLogStatus === key) return
    this.lastLogStatus = key
    console.log(`[thread-kit] ${message}`)
  }

  private async broadcastState(
    state: ClientStateSnapshot,
    excludeTargetId: string | null = null,
  ): Promise<void> {
    // 仅实时推送紧凑状态快照（重载后由 entry.ts 主动拉取 getState），不再重复上传整份 ui-bundle.js
    const expr = `window.__agyThreadKit?.applyState?.(${serializeForEval(state)});`
    for (const [tid, entry] of this.attached.entries()) {
      if (excludeTargetId && tid === excludeTargetId) continue
      await entry.conn.evaluate(expr).catch(() => {})
    }
  }

  private async attachPage(
    targetId: string,
    wsUrl: string,
    options: { requireDomVerify?: boolean; targetUrl?: string } = {},
  ): Promise<boolean> {
    if (this.attached.has(targetId) || this.stopped) return false
    const conn = await CdpConnection.connect(wsUrl)
    const entry: AttachedPage = {
      targetId,
      conn,
      mainFrameId: null,
      defaultContextFrameById: new Map<number, string>(),
      allContextFrameById: new Map<number, string>(),
      verifiedMainContextIds: new Set<number>(),
      newDocScriptId: null,
      refreshChain: Promise.resolve(),
    }

    if (options.requireDomVerify) {
      const isHostDom = await conn
        .evaluate<boolean>(
          'Boolean(document.querySelector(\'[data-testid="conversation-list-sidebar"], [data-testid="conversation-view"], [data-testid="agent-input-box"]\') || /\\bantigravity\\b/i.test(document.title || ""))',
          2500,
        )
        .catch(() => false)
      if (!isHostDom) {
        conn.close()
        this.rejectedTargetCooldown.set(targetId, {
          url: options.targetUrl || '',
          until: Date.now() + REJECTED_TARGET_COOLDOWN_MS,
        })
        return false
      }
    }

    this.rejectedTargetCooldown.delete(targetId)
    this.attached.set(targetId, entry)

    conn.onClose = (reason) => {
      if (this.attached.delete(targetId)) {
        console.log(`[thread-kit] detached page ${targetId} (${reason})`)
      }
    }

    conn.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { id?: string; parentId?: string } | undefined
      if (frame?.id && !frame.parentId) {
        entry.mainFrameId = frame.id
      }
    })

    conn.on('Runtime.executionContextCreated', (params) => {
      const ctx = params.context as
        | { id?: number; auxData?: { isDefault?: boolean; type?: string; frameId?: string } }
        | undefined
      if (typeof ctx?.id === 'number' && typeof ctx.auxData?.frameId === 'string' && ctx.auxData.frameId) {
        entry.allContextFrameById.set(ctx.id, ctx.auxData.frameId)
        if (ctx.auxData.isDefault === true || ctx.auxData.type === 'default') {
          entry.defaultContextFrameById.set(ctx.id, ctx.auxData.frameId)
        }
      }
    })

    conn.on('Runtime.executionContextDestroyed', (params) => {
      if (typeof params.executionContextId === 'number') {
        entry.defaultContextFrameById.delete(params.executionContextId)
        entry.allContextFrameById.delete(params.executionContextId)
        entry.verifiedMainContextIds.delete(params.executionContextId)
      }
    })

    conn.on('Runtime.executionContextsCleared', () => {
      entry.defaultContextFrameById.clear()
      entry.allContextFrameById.clear()
      entry.verifiedMainContextIds.clear()
    })

    conn.on('Runtime.bindingCalled', (params) => {
      if (params.name !== BINDING_NAME) return
      const payload = typeof params.payload === 'string' ? params.payload : ''
      let reqId = ''
      try {
        const parsed = JSON.parse(payload) as { id?: unknown }
        if (typeof parsed?.id === 'string') reqId = parsed.id
      } catch {
        // invalid JSON handled by router if context is allowed
      }
      void (async () => {
        const allowed = await verifyMainContext(entry, params.executionContextId, reqId)
        if (!allowed) {
          console.warn(
            `[thread-kit] rejected RPC from non-main contextId=${String(params.executionContextId)} (mainFrameId=${String(entry.mainFrameId)})`,
          )
          return
        }
        const { id, response } = await this.router.handleRawPayload(payload, targetId)
        const expr = `window.__agyThreadKitResolveRpc?.(${serializeForEval(id)}, ${serializeForEval(response)});`
        await conn.evaluate(expr).catch((err: unknown) => {
          console.error(
            '[thread-kit] failed to deliver RPC response:',
            err instanceof Error ? err.message : String(err),
          )
        })
      })().catch((err: unknown) => {
        console.error(
          '[thread-kit] unhandled RPC error:',
          err instanceof Error ? err.message : String(err),
        )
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
      await conn.evaluate(scriptSource).catch((err: unknown) => {
        console.error(
          `[thread-kit] initial UI inject error (${targetId}):`,
          err instanceof Error ? err.message : String(err),
        )
      })
      return true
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
        const { added, liveIds } = await this.forkService
          .syncLineageWithLiveIds()
          .catch(() => ({ added: 0, liveIds: new Set<string>() }))
        const pruned = await this.forkService.pruneDeletedConversations(liveIds).catch(() => [])
        if ((added > 0 || pruned.length > 0) && !this.stopped) {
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
      // H-5：检测 daemon.mjs 自身是否已在磁盘升级（10s 宽限期防重启抖动），若是则卸载旧 UI 并以退出码 1 触发 sidecar on-failure 重启
      if (
        this.selfScriptSig &&
        Date.now() - this.startedAt >= SELF_UPGRADE_GRACE_MS &&
        isDaemonMainEntry(process.argv[1])
      ) {
        const latestDaemonSig = getFileSigSafe(this.selfScriptPath)
        if (latestDaemonSig && latestDaemonSig !== this.selfScriptSig) {
          console.log(
            '[thread-kit] daemon.mjs updated on disk; detaching UI and exiting (code 1) for sidecar restart',
          )
          await this.stop()
          process.exit(1)
        }
      }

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

      const allPages = await listPageTargets(found.port)
      const allLiveIds = allPages ? new Set(allPages.map((p) => p.id)) : null

      // 仅移除已关闭 socket 或真正关闭的窗口，绝不因标题变更或单次 /json/list 抖动误杀已附着页面
      const detachedIds = pruneAttachedEntries(this.attached, allLiveIds)
      if (detachedIds.length > 0) {
        console.log(`[thread-kit] pruned closed page target(s): ${detachedIds.join(', ')}`)
      }

      if (allPages) {
        const now = Date.now()
        for (const id of [...this.rejectedTargetCooldown.keys()]) {
          if (!allLiveIds?.has(id)) this.rejectedTargetCooldown.delete(id)
        }
        for (const page of allPages) {
          const pageId = page.id
          const pageUrl = page.url || ''
          const wsUrl = page.webSocketDebuggerUrl
          if (this.attached.has(pageId) || !wsUrl) continue
          const directEligible = Boolean(isEligibleTarget(page))
          const candidateEligible = !directEligible && isCandidateLocalhostTarget(page)
          if (!directEligible && !candidateEligible) continue
          if (candidateEligible) {
            const cd = this.rejectedTargetCooldown.get(pageId)
            if (cd && cd.url === pageUrl && now < cd.until) {
              continue
            }
          }
          await this.attachPage(pageId, wsUrl, {
            requireDomVerify: candidateEligible,
            targetUrl: pageUrl,
          }).catch((err) => {
            console.error(
              `[thread-kit] attachPage(${pageId}) failed:`,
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
      } else if (allPages && allPages.length > 0) {
        this.logOnce(
          `no-eligible:${found.port}:${allPages.length}`,
          `CDP port ${found.port} ready (${allPages.length} page target(s)), waiting for Antigravity workbench page...`,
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
