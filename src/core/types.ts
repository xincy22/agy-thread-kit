/**
 * L0 共享类型契约：核心域、守护进程、Hook 与渲染层共用的纯 TypeScript 类型。
 */

const FORBIDDEN_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 严格校验会话 ID 字符集（防路径穿越与原型污染，供 RPC / Store / ForkService / Hook 共用）。 */
export function isSafeConversationId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  const trimmed = id.trim()
  if (!trimmed || trimmed.length > 128) return false
  if (FORBIDDEN_ID_KEYS.has(trimmed) || trimmed.includes('..')) return false
  return /^[A-Za-z0-9._-]+$/.test(trimmed)
}

/** 可独立开关的 UI 功能模块标识（新增或下线某个小功能仅需操作对应开关与单文件模块）。 */
export type FeatureId =
  | 'turnFork'
  | 'sidebarTree'
  | 'turnBookmarks'
  | 'treeBulkActions'
  | 'branchHistory'

export type FeatureFlags = Record<FeatureId, boolean>

export type LanguageSetting = 'auto' | 'zh-CN' | 'en'

export interface ThreadKitSettings {
  readonly features: FeatureFlags
  readonly navigateAfterFork: boolean
  readonly showHoverCutLine: boolean
  readonly language: LanguageSetting
}

/** 父子分支血缘边（以子会话 ID 为主键，确保单父树结构无歧义）。 */
export interface LineageEdge {
  readonly childId: string
  readonly parentId: string
  readonly forkTurnIndex: number
  readonly forkStepIndex?: number
  readonly ordinal?: number
  readonly createdAt: number
}

/** 对话轮次书签（挂在指定会话的指定 1-based AI 回复轮次上）。 */
export interface TurnBookmark {
  readonly id: string
  readonly conversationId: string
  readonly turnIndex: number
  readonly label: string
  readonly excerpt: string
  readonly createdAt: number
}

/** 守护进程持久化状态文件（`${PLUGIN_DATA}/state.json`）。 */
export interface PersistedState {
  readonly version: 1
  readonly lineage: Record<string, LineageEdge>
  readonly detachedIds: readonly string[]
  readonly collapsedIds: readonly string[]
  readonly bookmarks: Record<string, readonly TurnBookmark[]>
  readonly settings: ThreadKitSettings
}

/** 宿主或模拟层提供的标准化会话摘要。 */
export interface ConversationSummary {
  readonly id: string
  readonly title: string
  readonly projectId?: string
  readonly updatedAt: number
  readonly pinned?: boolean
  readonly running?: boolean
  readonly forkParentConversationId?: string
}

/** 多级分支树节点。 */
export interface TreeNode {
  readonly conversation: ConversationSummary
  readonly parentId: string | null
  readonly forkTurnIndex?: number
  readonly depth: number
  readonly visualDepth: number
  readonly collapsed: boolean
  readonly children: readonly TreeNode[]
  readonly descendantCount: number
  readonly hasRunningDescendant: boolean
}

/** 森林构建结果。 */
export interface ForestResult {
  readonly roots: readonly TreeNode[]
  readonly byId: Readonly<Record<string, TreeNode>>
  readonly childrenOf: Readonly<Record<string, readonly TreeNode[]>>
  readonly attachedChildIds: ReadonlySet<string>
}

/** 某条对话在树中的上下文关系（供顶栏面包屑快切使用）。 */
export interface BranchContext {
  readonly node: TreeNode | null
  readonly ancestors: readonly TreeNode[]
  readonly parent: TreeNode | null
  readonly siblings: readonly TreeNode[]
  readonly children: readonly TreeNode[]
  readonly hasFamily: boolean
}

/** 从 `transcript.jsonl` 解析出的逻辑对话轮次（1-based）。 */
export interface LogicalTurn {
  readonly turnIndex: number
  readonly userStepIndex: number
  readonly assistantStepIndex: number
  readonly userText: string
  readonly assistantText: string
  readonly assistantSteps?: readonly {
    readonly stepIndex: number
    readonly text: string
    readonly model?: string
    readonly toolNames?: readonly string[]
  }[]
  readonly model?: string
  readonly toolNames: readonly string[]
  readonly createdAt?: string
}

export interface TranscriptCheckpoint {
  readonly stepIndex: number
  readonly content: string
  readonly createdAt?: string
}

/** 写入 `${PLUGIN_DATA}/pending-hydration/<id>.json` 的一次性注入载荷。 */
export interface PendingHydration {
  readonly conversationId: string
  readonly sourceConversationId: string
  readonly sourceTitle: string
  readonly forkTurnIndex: number
  readonly systemMessage: string
  readonly createdAt: number
}

/** 单轮对话的轻量正文指纹（用于将虚拟化/懒加载的 DOM 回复精准映射到真实 1-based 轮次）。 */
export interface ConversationTurnMeta {
  readonly turnIndex: number
  readonly userStepIndex: number
  readonly assistantStepIndex: number
  readonly userKey: string
  readonly assistantHead: string
  readonly assistantTail: string
  readonly stepHeads: readonly string[]
  readonly stepTails: readonly string[]
}

/** 某条对话的权威轮次元数据（来自本地 `transcript_full.jsonl` / `transcript.jsonl`）。 */
export interface ConversationTurnsMeta {
  readonly conversationId: string
  readonly totalTurns: number
  readonly turns: readonly ConversationTurnMeta[]
}

/** 下发给前端注入 UI 的紧凑状态快照。 */
export interface ClientStateSnapshot {
  readonly lineage: Readonly<Record<string, LineageEdge>>
  readonly detachedIds: readonly string[]
  readonly collapsedIds: readonly string[]
  readonly bookmarks: Readonly<Record<string, readonly TurnBookmark[]>>
  readonly hydratedIds?: readonly string[]
  readonly pendingHydrationIds?: readonly string[]
  readonly settings: ThreadKitSettings
}

export type RpcAction =
  | 'getState'
  | 'getConversationTurnsMeta'
  | 'forkAtTurn'
  | 'toggleCollapse'
  | 'setCollapseAll'
  | 'renameConversation'
  | 'detachBranch'
  | 'archiveBranches'
  | 'toggleBookmark'
  | 'updateSettings'

export interface RpcRequest {
  readonly id: string
  readonly action: RpcAction
  readonly params?: Record<string, unknown>
}

export interface RpcResponse<T = unknown> {
  readonly ok: boolean
  readonly data?: T
  readonly state?: ClientStateSnapshot
  readonly error?: string
}
