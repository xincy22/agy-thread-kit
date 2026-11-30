import { describe, expect, it } from 'vitest'
import {
  buildConversationForest,
  collectDescendantIds,
  getAncestors,
  getBranchContext,
  MAX_VISUAL_DEPTH,
} from '../src/core/lineage-tree.ts'
import type { ConversationSummary, LineageEdge } from '../src/core/types.ts'

function mkConv(id: string, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    updatedAt: 1000,
    ...overrides,
  }
}

describe('core/lineage-tree', () => {
  it('builds multi-level nested forest with collapse state, running propagation, and clamped visualDepth', () => {
    const convs: ConversationSummary[] = [
      mkConv('root-a', { updatedAt: 5000 }),
      mkConv('c1', { updatedAt: 4000 }),
      mkConv('c2', { updatedAt: 3000 }),
      mkConv('g1', { updatedAt: 2000 }),
      mkConv('gg1', { updatedAt: 1500 }),
      mkConv('ggg1', { updatedAt: 1200 }),
      mkConv('gggg1', { updatedAt: 1100, running: true }),
      mkConv('root-b', { updatedAt: 100 }),
    ]
    const lineage: Record<string, LineageEdge> = {
      c1: { childId: 'c1', parentId: 'root-a', forkTurnIndex: 2, createdAt: 10 },
      c2: { childId: 'c2', parentId: 'root-a', forkTurnIndex: 4, createdAt: 20 },
      g1: { childId: 'g1', parentId: 'c1', forkTurnIndex: 3, createdAt: 30 },
      gg1: { childId: 'gg1', parentId: 'g1', forkTurnIndex: 1, createdAt: 40 },
      ggg1: { childId: 'ggg1', parentId: 'gg1', forkTurnIndex: 1, createdAt: 50 },
      gggg1: { childId: 'gggg1', parentId: 'ggg1', forkTurnIndex: 1, createdAt: 60 },
    }

    const forest = buildConversationForest(convs, lineage, ['root-a'])
    expect(forest.roots.map((r) => r.conversation.id)).toEqual(['root-a', 'root-b'])

    const rootA = forest.byId['root-a']
    expect(rootA.collapsed).toBe(true)
    expect(rootA.descendantCount).toBe(6)
    expect(rootA.hasRunningDescendant).toBe(true)
    expect(rootA.children.map((c) => c.conversation.id)).toEqual(['c1', 'c2'])

    const deepNode = forest.byId['gggg1']
    expect(deepNode.depth).toBe(5)
    expect(deepNode.visualDepth).toBe(MAX_VISUAL_DEPTH)
    expect(forest.attachedChildIds.has('gggg1')).toBe(true)
    expect(forest.attachedChildIds.has('root-a')).toBe(false)
  })

  it('guards against cycles, missing parents, and explicit detaches without hiding conversations', () => {
    const convs: ConversationSummary[] = [
      mkConv('a'),
      mkConv('b'),
      mkConv('orphan'),
      mkConv('detached', { forkParentConversationId: 'a' }),
    ]
    const lineage: Record<string, LineageEdge> = {
      a: { childId: 'a', parentId: 'b', forkTurnIndex: 1, createdAt: 10 },
      b: { childId: 'b', parentId: 'a', forkTurnIndex: 1, createdAt: 20 },
      orphan: { childId: 'orphan', parentId: 'deleted-parent', forkTurnIndex: 1, createdAt: 30 },
    }

    const forest = buildConversationForest(convs, lineage, [], ['detached'])
    // Both 'a' (cycle broken), 'orphan', and 'detached' stay visible
    expect(Object.keys(forest.byId).sort()).toEqual(['a', 'b', 'detached', 'orphan'])
    expect(forest.roots.some((r) => r.conversation.id === 'orphan')).toBe(true)
    expect(forest.roots.some((r) => r.conversation.id === 'detached')).toBe(true)
    expect(forest.byId['detached'].parentId).toBeNull()
  })

  it('computes ancestors, branch context for breadcrumbs, and bottom-up descendant ids', () => {
    const convs: ConversationSummary[] = [mkConv('r'), mkConv('b1'), mkConv('b2'), mkConv('b1a')]
    const lineage: Record<string, LineageEdge> = {
      b1: { childId: 'b1', parentId: 'r', forkTurnIndex: 2, createdAt: 1 },
      b2: { childId: 'b2', parentId: 'r', forkTurnIndex: 3, createdAt: 2 },
      b1a: { childId: 'b1a', parentId: 'b1', forkTurnIndex: 1, createdAt: 3 },
    }

    const forest = buildConversationForest(convs, lineage, [])
    expect(getAncestors(forest, 'b1a').map((n) => n.conversation.id)).toEqual(['r', 'b1'])

    const ctx = getBranchContext(forest, 'b1')
    expect(ctx.hasFamily).toBe(true)
    expect(ctx.parent?.conversation.id).toBe('r')
    expect(ctx.siblings.map((s) => s.conversation.id)).toEqual(['b1', 'b2'])
    expect(ctx.children.map((c) => c.conversation.id)).toEqual(['b1a'])

    expect(collectDescendantIds(forest, 'r')).toEqual(['b1a', 'b1', 'b2'])
  })
})
