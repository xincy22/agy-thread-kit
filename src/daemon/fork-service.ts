import fs from 'node:fs'
import path from 'node:path'
import {
  buildForkHydrationPayload,
  extractInheritedForkContext,
  parseHydrationSystemMessageTurns,
  parseTranscriptTurns,
  parseTranscriptTurnsMeta,
  resolveTurnIndexFromHints,
  sliceTurnsUpTo,
} from '../core/transcript.ts'
import type {
  ClientStateSnapshot,
  ConversationTurnsMeta,
  InheritedHistoryPayload,
  InheritedHistoryTurn,
  LineageEdge,
  LogicalTurn,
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

interface ParsedTranscriptBundle {
  readonly sig: string
  readonly raw: string
  readonly turns: readonly LogicalTurn[]
  readonly meta: ConversationTurnsMeta
}

const TRANSCRIPT_CACHE_MAX = 16

function resolveTranscriptFile(
  appDataDirs: readonly string[],
  conversationId: string,
): { filePath: string; sig: string } | null {
  // 优先读取完整无截断的 transcript_full.jsonl，不存在时再回退到紧凑版 transcript.jsonl
  const fileNames = ['transcript_full.jsonl', 'transcript.jsonl']
  for (const baseDir of appDataDirs) {
    const logsDir = path.join(baseDir, 'brain', conversationId, '.system_generated', 'logs')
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

/**
 * 对话分叉与分支管理编排服务（纯业务逻辑，不绑定 CDP 传输层）。
 */
export class ForkService {
  private readonly store: ThreadKitStore
  private readonly api: ConversationServiceClient
  private readonly appDataDirs: readonly string[]
  private readonly titleCache = new Map<string, string>()
  private readonly transcriptCache = new Map<string, ParsedTranscriptBundle>()

  constructor(options: {
    store: ThreadKitStore
    api: ConversationServiceClient
    appDataDir: string
    appDataDirs?: readonly string[]
  }) {
    this.store = options.store
    this.api = options.api
    const rawDirs = options.appDataDirs && options.appDataDirs.length > 0 ? options.appDataDirs : [options.appDataDir]
    this.appDataDirs = [...new Set(rawDirs.filter(Boolean).map((d) => path.resolve(d)))]
  }

  private loadTranscriptBundle(conversationId: string): ParsedTranscriptBundle {
    const found = resolveTranscriptFile(this.appDataDirs, conversationId)
    if (!found) {
      this.transcriptCache.delete(conversationId)
      return {
        sig: '',
        raw: '',
        turns: [],
        meta: { conversationId, totalTurns: 0, turns: [] },
      }
    }
    const cached = this.transcriptCache.get(conversationId)
    if (cached && cached.sig === found.sig) {
      return cached
    }
    let raw = ''
    try {
      raw = fs.readFileSync(found.filePath, 'utf8')
    } catch {
      raw = ''
    }
    const bundle: ParsedTranscriptBundle = {
      sig: found.sig,
      raw,
      turns: parseTranscriptTurns(raw),
      meta: parseTranscriptTurnsMeta(conversationId, raw),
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
      this.titleCache.set(conversationId, cleanHint)
      return cleanHint
    }
    const cached = this.titleCache.get(conversationId)
    if (cached) return cached
    if (this.api.isConfigured()) {
      try {
        const record = await this.api.getConversation(conversationId)
        const resolved = record?.annotations?.title?.trim() || record?.state?.summary?.trim()
        if (resolved) {
          this.titleCache.set(conversationId, resolved)
          return resolved
        }
      } catch {
        // ignore lookup failure and fall back cleanly
      }
    }
    return cleanHint || 'Untitled'
  }

  private resolveInheritedContext(
    sourceId: string,
    rawTranscript: string,
    depth = 0,
    visited: Set<string> = new Set(),
  ): string | undefined {
    if (depth > 3 || visited.has(sourceId)) return undefined
    visited.add(sourceId)

    // 1. 若源子分支尚未被首次消费，直接继承其 pending-hydration 中的完整上下文
    const pending = this.store.readPendingHydration(sourceId)
    if (pending?.systemMessage?.trim()) {
      return pending.systemMessage.trim()
    }

    // 2. 若源子分支已运行过，优先从其 transcript.jsonl 提取已注入的祖先分叉上下文
    const fromTranscript = extractInheritedForkContext(rawTranscript)
    if (fromTranscript) return fromTranscript

    // 3. 兜底：若血缘表中存在父会话，回溯重建父会话截断至分叉轮次的上下文
    const edge = this.store.getState().lineage[sourceId]
    if (!edge?.parentId || visited.has(edge.parentId)) return undefined
    const parentBundle = this.loadTranscriptBundle(edge.parentId)
    const grandparentCtx = this.resolveInheritedContext(edge.parentId, parentBundle.raw, depth + 1, visited)
    if (parentBundle.turns.length === 0 && !grandparentCtx) return undefined
    const reconstructed = buildForkHydrationPayload(sourceId, {
      sourceConversationId: edge.parentId,
      sourceTitle: edge.parentId,
      turns: parentBundle.turns,
      forkTurnIndex: edge.forkTurnIndex,
      inheritedContext: grandparentCtx,
      maxChars: 12_000,
    })
    return reconstructed.systemMessage
  }

  public async forkAtTurn(params: ForkAtTurnParams): Promise<ForkAtTurnResult> {
    const sourceId = params.sourceConversationId?.trim()
    if (!sourceId) {
      throw new Error('sourceConversationId is required')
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

    const sourceBundle = this.loadTranscriptBundle(sourceId)
    const turns = sourceBundle.turns
    const resolvedTurnHint = resolveTurnIndexFromHints(
      sourceBundle.meta,
      params.turnIndex,
      params.responseHeadHint,
      params.responseTailHint,
      params.userHint,
    )
    const inheritedContext = this.resolveInheritedContext(sourceId, sourceBundle.raw)
    const sliced = sliceTurnsUpTo(turns, resolvedTurnHint)
    const effectiveTurn =
      sliced.length > 0
        ? sliced[sliced.length - 1].turnIndex
        : Math.max(1, Math.floor(resolvedTurnHint ?? 1))
    const forkStepIndex =
      sliced.length > 0 ? sliced[sliced.length - 1].assistantStepIndex : undefined

    const ordinal = this.store.getNextBranchOrdinal(sourceId)
    const title = params.customTitle?.trim()
      ? params.customTitle.trim().slice(0, 120)
      : buildDefaultBranchTitle(sourceTitle, ordinal, this.store.getSettings().language)

    const created = await this.api.createConversation({
      projectId,
      environmentId,
      title,
      tags: ['thread-kit:fork', `fork-parent:${sourceId}`, `fork-turn:${effectiveTurn}`],
    })

    const hydration = buildForkHydrationPayload(created.id, {
      sourceConversationId: sourceId,
      sourceTitle,
      turns,
      forkTurnIndex: effectiveTurn,
      inheritedContext,
    })

    this.titleCache.set(sourceId, sourceTitle)
    this.titleCache.set(created.id, title)

    // 同步落盘一份结构化继承历史快照，确保即便父会话后续被删除，子分支仍能完整展示历史对话
    const ancestorHistory = await this.getInheritedHistory(sourceId).catch(() => null)
    const snapshotTurns: InheritedHistoryTurn[] = [
      ...(ancestorHistory?.turns ?? []),
      ...sliced.map((t) => ({
        sourceConversationId: sourceId,
        sourceTitle,
        turnIndex: t.turnIndex,
        userText: t.userText,
        assistantText: t.assistantText,
        toolNames: [...t.toolNames],
        ...(t.createdAt ? { createdAt: t.createdAt } : {}),
      })),
    ]

    this.store.writePendingHydration(hydration)
    try {
      this.store.writeHistorySnapshot({
        conversationId: created.id,
        parentId: sourceId,
        parentTitle: sourceTitle,
        forkTurnIndex: effectiveTurn,
        hydrated: false,
        turns: snapshotTurns,
      })
    } catch {
      // 快照写入失败不影响核心分叉流程
    }
    this.store.recordLineage({
      childId: created.id,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      ...(typeof forkStepIndex === 'number' ? { forkStepIndex } : {}),
      ordinal,
      createdAt: Date.now(),
    })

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
    if (!cid) return { conversationId: '', totalTurns: 0, turns: [] }
    return this.loadTranscriptBundle(cid).meta
  }

  /**
   * 按祖先链从根到父的时间顺序收集某条分支继承的历史对话轮次，供对话区可视化回放。
   */
  public async getInheritedHistory(conversationId: string): Promise<InheritedHistoryPayload | null> {
    const cid = conversationId?.trim()
    if (!cid) return null
    const state = this.store.getState()
    if (state.detachedIds.includes(cid)) return null
    const directEdge = state.lineage[cid]
    if (!directEdge) return null

    // 向上回溯祖先链（防环、最多 8 层），反转为从根到当前分支的顺序
    const chain: LineageEdge[] = []
    const visited = new Set<string>([cid])
    let cursor: LineageEdge | undefined = directEdge
    while (cursor && chain.length < 8) {
      chain.push(cursor)
      if (visited.has(cursor.parentId)) break
      visited.add(cursor.parentId)
      if (state.detachedIds.includes(cursor.parentId)) break
      cursor = state.lineage[cursor.parentId]
    }
    chain.reverse()

    const pendingDirect = this.store.readPendingHydration(cid)
    const directSnapshot = this.store.readHistorySnapshot(cid)
    const hydrated = this.store.isHydrated(cid) || !pendingDirect

    const collected: InheritedHistoryTurn[] = []
    let directParentTitle = 'Untitled'

    for (const edge of chain) {
      const edgePending =
        edge.childId === cid ? pendingDirect : this.store.readPendingHydration(edge.childId)
      const edgeSnapshot =
        edge.childId === cid ? directSnapshot : this.store.readHistorySnapshot(edge.childId)
      const titleHint =
        edgePending?.sourceTitle ||
        (edgeSnapshot?.parentId === edge.parentId ? edgeSnapshot.parentTitle : undefined)
      const segTitle = await this.resolveConversationTitle(edge.parentId, titleHint)
      if (edge.childId === cid) {
        directParentTitle = segTitle
      }

      const segBundle = this.loadTranscriptBundle(edge.parentId)
      const sliced = sliceTurnsUpTo(segBundle.turns, edge.forkTurnIndex)

      if (sliced.length > 0) {
        for (const t of sliced) {
          collected.push({
            sourceConversationId: edge.parentId,
            sourceTitle: segTitle,
            turnIndex: t.turnIndex,
            userText: t.userText,
            assistantText: t.assistantText,
            toolNames: [...t.toolNames],
            ...(t.createdAt ? { createdAt: t.createdAt } : {}),
          })
        }
        continue
      }

      // 父会话 transcript 缺失（例如父会话已删除或尚未落盘）时，回退至本地快照或待注入载荷
      const snapMatched = (edgeSnapshot?.turns ?? []).filter(
        (t) => t.sourceConversationId === edge.parentId,
      )
      if (snapMatched.length > 0) {
        collected.push(...snapMatched)
      } else if (collected.length === 0 && edgePending?.systemMessage) {
        collected.push(
          ...parseHydrationSystemMessageTurns(edgePending.systemMessage, edge.parentId, segTitle),
        )
      }
    }

    const finalTurns =
      collected.length > 0 ? collected : [...(directSnapshot?.turns ?? [])]

    return {
      conversationId: cid,
      parentId: directEdge.parentId,
      parentTitle: directParentTitle,
      forkTurnIndex: directEdge.forkTurnIndex,
      hydrated,
      turns: finalTurns,
    }
  }

  public async renameConversation(conversationId: string, title: string): Promise<ClientStateSnapshot> {
    const cleanId = conversationId?.trim()
    const cleanTitle = title?.trim()
    if (!cleanId || !cleanTitle) {
      throw new Error('conversationId and non-empty title are required')
    }
    await this.api.updateConversation(cleanId, { title: cleanTitle.slice(0, 120) })
    return this.store.getClientState()
  }

  public detachBranch(conversationId: string): ClientStateSnapshot {
    this.store.detachConversation(conversationId)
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
      if (!id || seen.has(id)) continue
      seen.add(id)
      try {
        if (mode === 'delete') {
          await this.api.deleteConversation(id)
        } else {
          await this.api.updateConversation(id, { archived: true })
        }
        processedIds.push(id)
      } catch (err: unknown) {
        // 删除目标若已 404 不存在，仍按已清理处理以便移除本地幽灵血缘
        if (mode === 'delete' && err instanceof ConversationServiceError && err.status === 404) {
          processedIds.push(id)
        } else {
          failedIds.push(id)
        }
      }
    }
    if (processedIds.length > 0) {
      this.store.removeConversations(processedIds)
    }
    return {
      processedIds,
      failedIds,
      state: this.store.getClientState(),
    }
  }

  /**
   * 通过官方 GetConversation 核验本地跟踪的会话 ID，仅对明确返回 HTTP 404 的已删会话清理幽灵状态。
   */
  public async pruneDeletedConversations(): Promise<string[]> {
    if (!this.api.isConfigured()) return []
    const tracked = this.store.getTrackedConversationIds()
    if (tracked.length === 0) return []
    const missingIds: string[] = []
    for (const id of tracked) {
      try {
        await this.api.getConversation(id)
      } catch (err: unknown) {
        if (err instanceof ConversationServiceError && err.status === 404) {
          missingIds.push(id)
        }
      }
    }
    if (missingIds.length > 0) {
      this.store.removeConversations(missingIds)
    }
    return missingIds
  }
}
