import fs from 'node:fs'
import path from 'node:path'
import {
  buildForkHydrationPayload,
  extractInheritedForkContext,
  parseTranscriptBundle,
  resolveModelUpToStep,
  resolveTurnIndexFromHints,
  sliceTurnsUpTo,
  type ParsedTranscriptData,
} from '../core/transcript.ts'
import {
  isSafeConversationId,
  type ClientStateSnapshot,
  type ConversationTurnsMeta,
  type LineageEdge,
} from '../core/types.ts'
import {
  ConversationServiceError,
  type ConversationRecord,
  type ConversationServiceClient,
} from './conversation-api.ts'
import type { ThreadKitStore } from './store.ts'

export interface ForkAtTurnParams {
  readonly sourceConversationId: string
  readonly turnIndex?: number
  readonly responseHeadHint?: string
  readonly responseTailHint?: string
  readonly userHint?: string
  readonly customTitle?: string
  readonly sourceTitleHint?: string
  readonly projectIdHint?: string
}

export interface ForkAtTurnResult {
  readonly conversationId: string
  readonly title: string
  readonly parentId: string
  readonly forkTurnIndex: number
  readonly state: ClientStateSnapshot
}

export interface ArchiveBranchesResult {
  readonly processedIds: readonly string[]
  readonly failedIds: readonly string[]
  readonly state: ClientStateSnapshot
}

interface CachedTranscriptBundle extends ParsedTranscriptData {
  readonly sig: string
  readonly raw: string
  readonly filePath?: string
}

const TRANSCRIPT_CACHE_MAX = 16
const TITLE_CACHE_MAX = 200
const CONFIRMED_DELETED_MAX = 500
const PRUNE_CONCURRENCY = 4

function resolveTranscriptFile(
  appDataDirs: readonly string[],
  conversationId: string,
): { filePath: string; sig: string } | null {
  if (!isSafeConversationId(conversationId)) return null
  const safeId = conversationId.trim()
  // 优先读取完整无截断的 transcript_full.jsonl，不存在时再回退到紧凑版 transcript.jsonl
  const fileNames = ['transcript_full.jsonl', 'transcript.jsonl']
  for (const baseDir of appDataDirs) {
    const brainRoot = path.resolve(baseDir, 'brain')
    const logsDir = path.resolve(brainRoot, safeId, '.system_generated', 'logs')
    const relLogs = path.relative(brainRoot, logsDir)
    if (!relLogs || relLogs.startsWith('..') || path.isAbsolute(relLogs)) {
      continue
    }
    for (const fileName of fileNames) {
      const candidate = path.join(logsDir, fileName)
      try {
        if (!fs.existsSync(candidate)) continue
        const stat = fs.statSync(candidate)
        if (!stat.isFile() || stat.size <= 0) continue
        return {
          filePath: candidate,
          sig: `${candidate}:${stat.size}:${Math.floor(stat.mtimeMs)}`,
        }
      } catch {
        // try next candidate
      }
    }
  }
  return null
}

function buildDefaultBranchTitle(
  baseTitle: string,
  siblingOrdinal: number,
  language: string,
): string {
  const cleanBase = baseTitle.replace(/\s+/g, ' ').trim() || 'Untitled'
  // 去掉已有的分支后缀避免越分越长
  const stripped = cleanBase.replace(/\s*(?:·\s*分支\s*\d+|\(\d+\))$/u, '').trim() || cleanBase
  const isZh = language === 'zh-CN' || (language === 'auto' && /[\u4e00-\u9fff]/.test(stripped))
  return isZh ? `${stripped} · 分支 ${siblingOrdinal}` : `${stripped} (${siblingOrdinal})`
}

function parseForkTagsFromRecord(record: ConversationRecord): LineageEdge | null {
  if (!isSafeConversationId(record.id)) return null
  const allTags = [
    ...(record.metadata?.tags ?? []),
    ...(record.annotations?.tags ?? []),
  ]
  if (!allTags.includes('thread-kit:fork')) return null
  let parentId = ''
  let forkTurnIndex = 1
  for (const tag of allTags) {
    if (tag.startsWith('fork-parent:')) {
      const candidate = tag.slice('fork-parent:'.length).trim()
      if (isSafeConversationId(candidate)) parentId = candidate
    } else if (tag.startsWith('fork-turn:')) {
      const num = Number(tag.slice('fork-turn:'.length).trim())
      if (Number.isFinite(num) && num >= 1) forkTurnIndex = Math.floor(num)
    }
  }
  if (!parentId || parentId === record.id) return null
  const createdMs = record.metadata?.createTime ? Date.parse(record.metadata.createTime) : NaN
  return {
    childId: record.id.trim(),
    parentId,
    forkTurnIndex,
    createdAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : Date.now(),
  }
}

/**
 * 对话分叉与分支管理编排服务（纯业务逻辑，不绑定 CDP 传输层）。
 */
export class ForkService {
  private readonly store: ThreadKitStore
  private readonly api: ConversationServiceClient
  private readonly appDataDirs: readonly string[]
  private readonly titleCache = new Map<string, string>()
  private readonly transcriptCache = new Map<string, CachedTranscriptBundle>()
  private readonly confirmedDeletedIds = new Set<string>()

  constructor(options: {
    store: ThreadKitStore
    api: ConversationServiceClient
    appDataDir: string
    appDataDirs?: readonly string[]
  }) {
    this.store = options.store
    this.api = options.api
    const rawDirs =
      options.appDataDirs && options.appDataDirs.length > 0 ? options.appDataDirs : [options.appDataDir]
    this.appDataDirs = [...new Set(rawDirs.filter(Boolean).map((d) => path.resolve(d)))]
  }

  private markConfirmedDeleted(conversationId: string): void {
    if (!isSafeConversationId(conversationId)) return
    const clean = conversationId.trim()
    if (this.confirmedDeletedIds.has(clean)) {
      this.confirmedDeletedIds.delete(clean)
    } else if (this.confirmedDeletedIds.size >= CONFIRMED_DELETED_MAX) {
      const oldest = this.confirmedDeletedIds.values().next().value
      if (oldest) this.confirmedDeletedIds.delete(oldest)
    }
    this.confirmedDeletedIds.add(clean)
  }

  private setCachedTitle(conversationId: string, title: string): void {
    const clean = title.trim()
    if (!clean || clean === 'Untitled') return
    if (this.titleCache.has(conversationId)) {
      this.titleCache.delete(conversationId)
    } else if (this.titleCache.size >= TITLE_CACHE_MAX) {
      const oldest = this.titleCache.keys().next().value
      if (oldest) this.titleCache.delete(oldest)
    }
    this.titleCache.set(conversationId, clean)
  }

  private loadTranscriptBundle(conversationId: string): CachedTranscriptBundle {
    if (!isSafeConversationId(conversationId)) {
      return {
        sig: '',
        raw: '',
        turns: [],
        checkpoints: [],
        meta: { conversationId: '', totalTurns: 0, turns: [] },
      }
    }
    const found = resolveTranscriptFile(this.appDataDirs, conversationId)
    if (!found) {
      this.transcriptCache.delete(conversationId)
      return {
        sig: '',
        raw: '',
        turns: [],
        checkpoints: [],
        meta: { conversationId, totalTurns: 0, turns: [] },
      }
    }
    const cached = this.transcriptCache.get(conversationId)
    if (cached && cached.sig === found.sig) {
      // LRU：命中刷新顺序
      this.transcriptCache.delete(conversationId)
      this.transcriptCache.set(conversationId, cached)
      return cached
    }
    let raw = ''
    try {
      raw = fs.readFileSync(found.filePath, 'utf8')
    } catch {
      raw = ''
    }
    const parsed = parseTranscriptBundle(conversationId, raw)
    const bundle: CachedTranscriptBundle = {
      sig: found.sig,
      raw,
      filePath: found.filePath,
      ...parsed,
    }
    if (this.transcriptCache.size >= TRANSCRIPT_CACHE_MAX) {
      const oldest = this.transcriptCache.keys().next().value
      if (oldest) this.transcriptCache.delete(oldest)
    }
    this.transcriptCache.set(conversationId, bundle)
    return bundle
  }

  private async resolveConversationTitle(conversationId: string, hint?: string): Promise<string> {
    const cleanHint = hint?.trim()
    if (cleanHint && cleanHint !== 'Untitled') {
      this.setCachedTitle(conversationId, cleanHint)
      return cleanHint
    }
    const cached = this.titleCache.get(conversationId)
    if (cached) return cached
    if (this.api.isConfigured() && isSafeConversationId(conversationId)) {
      try {
        const record = await this.api.getConversation(conversationId)
        const resolved = record?.annotations?.title?.trim() || record?.state?.summary?.trim()
        if (resolved) {
          this.setCachedTitle(conversationId, resolved)
          return resolved
        }
      } catch {
        // ignore lookup failure and fall back cleanly
      }
    }
    return cleanHint || 'Untitled'
  }

  private async resolveInheritedContext(
    sourceId: string,
    sourceBundle: CachedTranscriptBundle,
    cutoffStepIndex: number | undefined,
    depth = 0,
    visited: Set<string> = new Set(),
  ): Promise<string | undefined> {
    if (depth > 3 || visited.has(sourceId)) return undefined
    visited.add(sourceId)

    // An eligible checkpoint already includes the fork's inherited history.
    if (
      cutoffStepIndex !== undefined &&
      sourceBundle.checkpoints.some((checkpoint) => checkpoint.stepIndex <= cutoffStepIndex)
    ) {
      return undefined
    }

    // 1. 若源子分支已运行且轨迹已有完整交付的祖先分叉上下文，优先直接提取（兼容宿主 hook 包装前缀）
    const fromTranscript = extractInheritedForkContext(sourceBundle.raw)
    if (fromTranscript) return fromTranscript

    // 2. 若源子分支尚未完成注入（包括尚未打开，或已写入 Step 0 USER_INPUT 但 SessionStart 尚未交付），继承其 pending-hydration
    const pending = this.store.readPendingHydration(sourceId)
    if (pending?.systemMessage?.trim()) return pending.systemMessage.trim()

    // 3. 兜底：若血缘表中存在父会话，回溯重建父会话截断至分叉轮次的上下文（使用真实父标题而非 UUID）
    const edge = this.store.getState().lineage[sourceId]
    if (!edge?.parentId || visited.has(edge.parentId)) return undefined
    const parentBundle = this.loadTranscriptBundle(edge.parentId)
    const parentCutoff = edge.forkStepIndex
      ?? sliceTurnsUpTo(parentBundle.turns, edge.forkTurnIndex).at(-1)?.assistantStepIndex
    const grandparentCtx = await this.resolveInheritedContext(
      edge.parentId,
      parentBundle,
      parentCutoff,
      depth + 1,
      visited,
    )
    if (
      parentBundle.turns.length === 0 &&
      !grandparentCtx &&
      (parentCutoff === undefined || !parentBundle.checkpoints.some((checkpoint) => checkpoint.stepIndex <= parentCutoff))
    ) {
      return undefined
    }
    const parentTitle = await this.resolveConversationTitle(edge.parentId)
    const reconstructed = buildForkHydrationPayload(sourceId, {
      sourceConversationId: edge.parentId,
      sourceTitle: parentTitle,
      turns: parentBundle.turns,
      forkTurnIndex: edge.forkTurnIndex,
      forkStepIndex: edge.forkStepIndex,
      checkpoints: parentBundle.checkpoints,
      sourceTranscriptPath: parentBundle.filePath,
      inheritedContext: grandparentCtx,
      maxBytes: 22_000,
    })
    return reconstructed.systemMessage
  }

  public async forkAtTurn(params: ForkAtTurnParams): Promise<ForkAtTurnResult> {
    const sourceId = params.sourceConversationId?.trim()
    if (!isSafeConversationId(sourceId)) {
      throw new Error('Valid sourceConversationId is required')
    }

    let sourceRecord: ConversationRecord | null = null
    try {
      sourceRecord = await this.api.getConversation(sourceId)
    } catch {
      // 若 API 不可用或正在离线测试，createConversation 会再给出明确报错
    }

    const sourceTitle =
      sourceRecord?.annotations?.title?.trim() ||
      sourceRecord?.state?.summary?.trim() ||
      params.sourceTitleHint?.trim() ||
      'Untitled'
    const projectId =
      sourceRecord?.metadata?.projectId?.trim() || params.projectIdHint?.trim() || undefined
    const environmentId =
      projectId && sourceRecord?.metadata?.environmentId?.trim()
        ? sourceRecord.metadata.environmentId.trim()
        : undefined

    // 先在 CreateConversation 之前完成全部日志解析、轮次校验与祖先上下文准备，消除 SessionStart 写入竞态窗口
    const sourceBundle = this.loadTranscriptBundle(sourceId)
    const turns = sourceBundle.turns
    const resolvedTurnHint = resolveTurnIndexFromHints(
      sourceBundle.meta,
      params.turnIndex,
      params.responseHeadHint,
      params.responseTailHint,
      params.userHint,
    )
    const sliced = sliceTurnsUpTo(turns, resolvedTurnHint)
    const effectiveTurn =
      sliced.length > 0
        ? sliced[sliced.length - 1].turnIndex
        : Math.max(1, Math.floor(resolvedTurnHint ?? 1))
    const forkStepIndex =
      sliced.length > 0 ? sliced[sliced.length - 1].assistantStepIndex : undefined
    const forkModel = resolveModelUpToStep(sourceBundle, forkStepIndex)
    const inheritedContext = await this.resolveInheritedContext(sourceId, sourceBundle, forkStepIndex)

    const ordinal = this.store.getNextBranchOrdinal(sourceId)
    const title = params.customTitle?.trim()
      ? params.customTitle.trim().slice(0, 120)
      : buildDefaultBranchTitle(sourceTitle, ordinal, this.store.getSettings().language)

    // Use the model at the fork boundary. Retry with the default if the host rejects it.
    const baseCreateInput = {
      projectId,
      environmentId,
      title,
      tags: ['thread-kit:fork', `fork-parent:${sourceId}`, `fork-turn:${effectiveTurn}`],
    }
    let created: ConversationRecord
    if (forkModel) {
      try {
        created = await this.api.createConversation({
          ...baseCreateInput,
          model: forkModel,
        })
      } catch (err: unknown) {
        if (
          err instanceof ConversationServiceError &&
          (err.status === 400 || err.status === 404 || err.status === 422 || /model/i.test(err.message))
        ) {
          console.warn(
            `[thread-kit] CreateConversation rejected model "${forkModel}" (${err.message}); retrying with default model`,
          )
          created = await this.api.createConversation(baseCreateInput)
        } else {
          throw err
        }
      }
    } else {
      created = await this.api.createConversation(baseCreateInput)
    }

    // CreateConversation 返回后零 await 间隔立刻同步落盘 pending-hydration 与血缘，避免 SessionStart 扑空
    const hydration = buildForkHydrationPayload(created.id, {
      sourceConversationId: sourceId,
      sourceTitle,
      turns,
      forkTurnIndex: effectiveTurn,
      forkStepIndex,
      checkpoints: sourceBundle.checkpoints,
      sourceTranscriptPath: sourceBundle.filePath,
      inheritedContext,
    })
    this.store.writePendingHydration(hydration)
    this.store.recordLineage({
      childId: created.id,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      ...(typeof forkStepIndex === 'number' ? { forkStepIndex } : {}),
      ordinal,
      createdAt: Date.now(),
    })

    this.setCachedTitle(sourceId, sourceTitle)
    this.setCachedTitle(created.id, title)

    return {
      conversationId: created.id,
      title,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      state: this.store.getClientState(),
    }
  }

  /**
   * 读取某条对话完整 `transcript_full.jsonl`（或回退 `transcript.jsonl`）的全量轮次指纹，
   * 用于把懒加载/虚拟化视口里的 DOM 回复精确对齐到真实轮次。
   */
  public getConversationTurnsMeta(conversationId: string): ConversationTurnsMeta {
    const cid = conversationId?.trim()
    if (!isSafeConversationId(cid)) {
      return { conversationId: '', totalTurns: 0, turns: [] }
    }
    return this.loadTranscriptBundle(cid).meta
  }

  public async renameConversation(conversationId: string, title: string): Promise<ClientStateSnapshot> {
    const cleanId = conversationId?.trim()
    const cleanTitle = title?.trim()
    if (!isSafeConversationId(cleanId) || !cleanTitle) {
      throw new Error('Valid conversationId and non-empty title are required')
    }
    const finalTitle = cleanTitle.slice(0, 120)
    await this.api.updateConversation(cleanId, { title: finalTitle })
    this.setCachedTitle(cleanId, finalTitle)
    return this.store.getClientState()
  }

  public detachBranch(conversationId: string): ClientStateSnapshot {
    if (!isSafeConversationId(conversationId)) {
      throw new Error('Valid conversationId is required')
    }
    this.store.detachConversation(conversationId.trim())
    return this.store.getClientState()
  }

  public async archiveBranches(
    conversationIds: readonly string[],
    mode: 'archive' | 'delete' = 'archive',
  ): Promise<ArchiveBranchesResult> {
    const processedIds: string[] = []
    const failedIds: string[] = []
    const seen = new Set<string>()
    for (const rawId of conversationIds) {
      const id = rawId?.trim()
      if (!isSafeConversationId(id) || seen.has(id)) continue
      seen.add(id)
      try {
        if (mode === 'delete') {
          await this.api.deleteConversation(id)
        } else {
          await this.api.updateConversation(id, { archived: true })
        }
        processedIds.push(id)
      } catch (err: unknown) {
        if (mode === 'delete' && err instanceof ConversationServiceError && err.status === 404) {
          processedIds.push(id)
        } else {
          failedIds.push(id)
        }
      }
    }
    // 仅永久删除时清理血缘与书签；归档时保留本地血缘/书签，用户日后在宿主中取消归档可完整恢复分支层级
    if (mode === 'delete' && processedIds.length > 0) {
      this.store.removeConversations(processedIds)
      for (const id of processedIds) {
        this.markConfirmedDeleted(id)
        this.titleCache.delete(id)
        this.transcriptCache.delete(id)
      }
    }
    return {
      processedIds,
      failedIds,
      state: this.store.getClientState(),
    }
  }

  /**
   * 复用官方 `ConversationService.ListConversations(tags: ['thread-kit:fork'])` 自动回读并补全缺失的父子血缘边，
   * 跳过已知 404 父节点，同时返回本轮确认存活的会话 ID 集合供 `pruneDeletedConversations` 免重复探测。
   */
  public async syncLineageWithLiveIds(): Promise<{ added: number; liveIds: Set<string> }> {
    const liveIds = new Set<string>()
    if (!this.api.isConfigured()) return { added: 0, liveIds }
    const discovered: LineageEdge[] = []
    let pageToken: string | undefined
    for (let page = 0; page < 5; page++) {
      const res = await this.api.listConversationsPage({
        tags: ['thread-kit:fork'],
        pageSize: 100,
        includeArchived: false,
        pageToken,
      })
      for (const rec of res.conversations) {
        if (isSafeConversationId(rec.id)) {
          liveIds.add(rec.id.trim())
          this.confirmedDeletedIds.delete(rec.id.trim())
        }
        const edge = parseForkTagsFromRecord(rec)
        if (edge && !this.confirmedDeletedIds.has(edge.parentId)) {
          discovered.push(edge)
        }
        const title = rec.annotations?.title?.trim() || rec.state?.summary?.trim()
        if (title) this.setCachedTitle(rec.id, title)
      }
      if (!res.nextPageToken) break
      pageToken = res.nextPageToken
    }
    const added = this.store.reconcileHostLineage(discovered)
    return { added, liveIds }
  }

  public async syncLineageFromHost(): Promise<number> {
    const { added } = await this.syncLineageWithLiveIds()
    return added
  }

  /**
   * 通过官方 GetConversation 核验本地跟踪的会话 ID（跳过本轮已知存活 ID，受控并发，不阻塞主循环），
   * 仅对明确返回 HTTP 404 的已删会话清理幽灵状态并记录 `confirmedDeletedIds` 防止孤儿分支震荡复活。
   */
  public async pruneDeletedConversations(knownLiveIds?: ReadonlySet<string>): Promise<string[]> {
    if (!this.api.isConfigured()) return []
    const tracked = this.store
      .getTrackedConversationIds()
      .filter((id) => isSafeConversationId(id) && !knownLiveIds?.has(id))
    if (tracked.length === 0) return []
    const missingIds: string[] = []
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < tracked.length) {
        const id = tracked[cursor++]
        try {
          await this.api.getConversation(id)
          this.confirmedDeletedIds.delete(id)
        } catch (err: unknown) {
          if (err instanceof ConversationServiceError && err.status === 404) {
            missingIds.push(id)
            this.markConfirmedDeleted(id)
          }
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(PRUNE_CONCURRENCY, tracked.length) },
      () => worker(),
    )
    await Promise.all(workers)

    if (missingIds.length > 0) {
      this.store.removeConversations(missingIds)
      for (const id of missingIds) {
        this.titleCache.delete(id)
        this.transcriptCache.delete(id)
      }
    }
    return missingIds
  }
}
