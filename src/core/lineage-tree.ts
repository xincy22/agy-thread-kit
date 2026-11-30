import type {
  BranchContext,
  ConversationSummary,
  ForestResult,
  LineageEdge,
  TreeNode,
} from './types.ts'

/** 侧栏视觉最大缩进层级，防止多层深分支挤爆标题宽度。 */
export const MAX_VISUAL_DEPTH = 4

interface MutableTreeNode {
  conversation: ConversationSummary
  parentId: string | null
  forkTurnIndex?: number
  depth: number
  visualDepth: number
  collapsed: boolean
  children: MutableTreeNode[]
  descendantCount: number
  hasRunningDescendant: boolean
}

/**
 * 判断引入 `childId -> candidateParentId` 是否会形成环。
 */
function wouldCreateCycle(
  childId: string,
  candidateParentId: string,
  parentById: Map<string, string>,
): boolean {
  let cursor: string | undefined = candidateParentId
  const visited = new Set<string>([childId])
  while (cursor) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = parentById.get(cursor)
  }
  return false
}

/**
 * 将扁平会话列表与父子血缘关系构建为无环多叉森林。
 *
 * 规则：
 * 1. 显式 `detachedIds` 中的会话强制提升为根节点（即便是从其他会话分叉来的）。
 * 2. 缺失父会话（父对话被删除/归档）或存在环时自动提升为根节点，绝不丢会话。
 * 3. 子节点按创建时间升序排列（保持「分支 1 / 分支 2」稳定顺序）。
 */
export function buildConversationForest(
  conversations: readonly ConversationSummary[],
  lineage: Readonly<Record<string, LineageEdge>>,
  collapsedIds: ReadonlySet<string> | readonly string[],
  detachedIds: ReadonlySet<string> | readonly string[] = [],
): ForestResult {
  const collapsedSet = collapsedIds instanceof Set ? collapsedIds : new Set(collapsedIds)
  const detachedSet = detachedIds instanceof Set ? detachedIds : new Set(detachedIds)

  const convById = new Map<string, ConversationSummary>()
  const inputOrder = new Map<string, number>()
  for (let i = 0; i < conversations.length; i++) {
    const conv = conversations[i]
    if (!conv || !conv.id || convById.has(conv.id)) continue
    convById.set(conv.id, conv)
    inputOrder.set(conv.id, i)
  }

  // 解析每条会话的最终合法 parentId
  const parentById = new Map<string, string>()
  const turnByChildId = new Map<string, number>()
  for (const conv of convById.values()) {
    if (detachedSet.has(conv.id)) continue
    const edge = Object.prototype.hasOwnProperty.call(lineage, conv.id) ? lineage[conv.id] : undefined
    const candidateParentId = edge?.parentId || conv.forkParentConversationId || ''
    if (!candidateParentId || candidateParentId === conv.id || !convById.has(candidateParentId)) {
      continue
    }
    if (!wouldCreateCycle(conv.id, candidateParentId, parentById)) {
      parentById.set(conv.id, candidateParentId)
      if (typeof edge?.forkTurnIndex === 'number' && edge.forkTurnIndex > 0) {
        turnByChildId.set(conv.id, edge.forkTurnIndex)
      }
    }
  }

  // 创建可变节点并按输入顺序收集顶层根与子列表
  const nodeMap = new Map<string, MutableTreeNode>()
  for (const conv of convById.values()) {
    const parentId = parentById.get(conv.id) ?? null
    nodeMap.set(conv.id, {
      conversation: conv,
      parentId,
      forkTurnIndex: turnByChildId.get(conv.id),
      depth: 0,
      visualDepth: 0,
      collapsed: collapsedSet.has(conv.id),
      children: [],
      descendantCount: 0,
      hasRunningDescendant: false,
    })
  }

  const rootNodes: MutableTreeNode[] = []
  for (const node of nodeMap.values()) {
    if (node.parentId && nodeMap.has(node.parentId)) {
      nodeMap.get(node.parentId)!.children.push(node)
    } else {
      rootNodes.push(node)
    }
  }

  // 根节点维持宿主原生顺序；子节点按分叉创建时间升序排列，便于对照阅读
  rootNodes.sort(
    (a, b) => (inputOrder.get(a.conversation.id) ?? 0) - (inputOrder.get(b.conversation.id) ?? 0),
  )

  const sortChildren = (node: MutableTreeNode): void => {
    node.children.sort((a, b) => {
      const ea = lineage[a.conversation.id]?.createdAt ?? a.conversation.updatedAt
      const eb = lineage[b.conversation.id]?.createdAt ?? b.conversation.updatedAt
      if (ea !== eb) return ea - eb
      return (inputOrder.get(a.conversation.id) ?? 0) - (inputOrder.get(b.conversation.id) ?? 0)
    })
    for (const child of node.children) sortChildren(child)
  }
  for (const root of rootNodes) sortChildren(root)

  // 自顶向下标注深度，自底向上聚合子孙数与运行态透传
  const attachedChildIds = new Set<string>()
  const finalizeNode = (node: MutableTreeNode, depth: number): void => {
    node.depth = depth
    node.visualDepth = Math.min(depth, MAX_VISUAL_DEPTH)
    let totalDescendants = 0
    let anyChildRunning = false
    for (const child of node.children) {
      attachedChildIds.add(child.conversation.id)
      finalizeNode(child, depth + 1)
      totalDescendants += 1 + child.descendantCount
      if (child.conversation.running || child.hasRunningDescendant) {
        anyChildRunning = true
      }
    }
    node.descendantCount = totalDescendants
    node.hasRunningDescendant = anyChildRunning
  }
  for (const root of rootNodes) finalizeNode(root, 0)

  const byId: Record<string, TreeNode> = {}
  const childrenOf: Record<string, readonly TreeNode[]> = {}
  for (const [id, node] of nodeMap.entries()) {
    byId[id] = node
    childrenOf[id] = node.children
  }

  return {
    roots: rootNodes,
    byId,
    childrenOf,
    attachedChildIds,
  }
}

/**
 * 获取当前会话的祖先链（自根节点到直接父节点，不含自身）。
 */
export function getAncestors(forest: ForestResult, conversationId: string): readonly TreeNode[] {
  const result: TreeNode[] = []
  let cursor = forest.byId[conversationId]?.parentId ?? null
  const seen = new Set<string>([conversationId])
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const node = forest.byId[cursor]
    if (!node) break
    result.unshift(node)
    cursor = node.parentId
  }
  return result
}

/**
 * 获取当前会话用于顶部面包屑快切栏的完整家族上下文。
 */
export function getBranchContext(forest: ForestResult, conversationId: string): BranchContext {
  const node = forest.byId[conversationId] ?? null
  if (!node) {
    return {
      node: null,
      ancestors: [],
      parent: null,
      siblings: [],
      children: [],
      hasFamily: false,
    }
  }

  const ancestors = getAncestors(forest, conversationId)
  const parent = node.parentId ? (forest.byId[node.parentId] ?? null) : null
  const siblings = parent ? [...parent.children] : []
  const children = [...node.children]
  const hasFamily = Boolean(parent || children.length > 0)

  return {
    node,
    ancestors,
    parent,
    siblings,
    children,
    hasFamily,
  }
}

/**
 * 收集某会话下全部后代分支 ID（子优先顺序，供批量归档/删除使用）。
 */
export function collectDescendantIds(forest: ForestResult, conversationId: string): string[] {
  const root = forest.byId[conversationId]
  if (!root) return []
  const result: string[] = []
  const walk = (node: TreeNode): void => {
    for (const child of node.children) {
      walk(child)
      result.push(child.conversation.id)
    }
  }
  walk(root)
  return result
}
