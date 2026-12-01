import fs from 'node:fs'
import path from 'node:path'
import { buildForkHydrationPayload, parseTranscriptTurns, sliceTurnsUpTo } from '../core/transcript.ts'
import type { ClientStateSnapshot, LogicalTurn } from '../core/types.ts'
import type { ConversationRecord, ConversationServiceClient } from './conversation-api.ts'
import type { ThreadKitStore } from './store.ts'

export interface ForkAtTurnParams {
  readonly sourceConversationId: string
  readonly turnIndex?: number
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

function readTranscriptTurnsSafe(appDataDirs: readonly string[], conversationId: string): LogicalTurn[] {
  for (const baseDir of appDataDirs) {
    const transcriptPath = path.join(
      baseDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    try {
      if (!fs.existsSync(transcriptPath)) continue
      const text = fs.readFileSync(transcriptPath, 'utf8')
      const turns = parseTranscriptTurns(text)
      if (turns.length > 0) return turns
    } catch {
      // try next candidate directory
    }
  }
  return []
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

    const turns = readTranscriptTurnsSafe(this.appDataDirs, sourceId)
    const sliced = sliceTurnsUpTo(turns, params.turnIndex)
    const effectiveTurn =
      sliced.length > 0
        ? sliced[sliced.length - 1].turnIndex
        : Math.max(1, Math.floor(params.turnIndex ?? 1))
    const forkStepIndex =
      sliced.length > 0 ? sliced[sliced.length - 1].assistantStepIndex : undefined

    const ordinal = this.store.countDirectChildren(sourceId) + 1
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
    })

    this.store.writePendingHydration(hydration)
    this.store.recordLineage({
      childId: created.id,
      parentId: sourceId,
      forkTurnIndex: effectiveTurn,
      ...(typeof forkStepIndex === 'number' ? { forkStepIndex } : {}),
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
    for (const rawId of conversationIds) {
      const id = rawId?.trim()
      if (!id) continue
      try {
        if (mode === 'delete') {
          await this.api.deleteConversation(id)
        } else {
          await this.api.updateConversation(id, { archived: true })
        }
        processedIds.push(id)
      } catch {
        failedIds.push(id)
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
}
