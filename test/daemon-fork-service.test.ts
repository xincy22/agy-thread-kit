import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FORK_CONTEXT_END_MARKER } from '../src/core/transcript.ts'
import { ConversationServiceClient } from '../src/daemon/conversation-api.ts'
import { ForkService } from '../src/daemon/fork-service.ts'
import { createRpcRouter } from '../src/daemon/rpc-router.ts'
import { ThreadKitStore } from '../src/daemon/store.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-fork-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('daemon/fork-service & rpc-router', () => {
  it('forks at historical turn, slices transcript, writes pending hydration, and handles rename/detach/archive', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const sourceId = 'conv-src-1'

    const logDir = path.join(appDataDir, 'brain', sourceId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nTurn 1 Q\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          content: 'Turn 1 A',
        }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\nTurn 2 Q\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          model: 'model-switched-after-cut',
          content: 'Turn 2 A',
        }),
      ].join('\n'),
      'utf8',
    )

    const calls: Array<{ method: string; body: Record<string, unknown> }> = []
    let nextChildSeq = 1
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      calls.push({ method, body })

      if (method === 'GetConversation') {
        return new Response(
          JSON.stringify({
            id: sourceId,
            metadata: { projectId: 'proj-1', environmentId: 'env-1' },
            annotations: { title: '插件架构讨论' },
          }),
          { status: 200 },
        )
      }
      if (method === 'CreateConversation') {
        return new Response(
          JSON.stringify({
            conversation: {
              id: `conv-child-${nextChildSeq++}`,
              annotations: { title: body.title },
            },
          }),
          { status: 200 },
        )
      }
      if (method === 'UpdateConversation') {
        return new Response(JSON.stringify({ id: body.conversationId, annotations: body.annotations }), {
          status: 200,
        })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({
      lsAddress: 'http://127.0.0.1:51000/',
      csrfToken: 'test-token',
      fetchImpl: fakeFetch,
    })
    const forkService = new ForkService({
      store,
      api,
      appDataDir: makeTempDir(),
      appDataDirs: [makeTempDir(), appDataDir],
    })
    let changeNotifications = 0
    const router = createRpcRouter({
      store,
      forkService,
      onStateChanged: () => {
        changeNotifications += 1
      },
    })

    const forkRes = await router.handleRawPayload(
      JSON.stringify({
        id: 'rpc-1',
        action: 'forkAtTurn',
        params: { sourceConversationId: sourceId, turnIndex: 1 },
      }),
    )
    expect(forkRes.response.ok).toBe(true)
    const forked = forkRes.response.data as { conversationId: string; title: string; forkTurnIndex: number }
    expect(forked.conversationId).toBe('conv-child-1')
    expect(forked.title).toBe('插件架构讨论 · 分支 1')
    expect(forked.forkTurnIndex).toBe(1)
    expect(changeNotifications).toBe(1)

    const createCall = calls.find((c) => c.method === 'CreateConversation')
    expect(createCall?.body.model).toBe('gemini-4-neon-xhigh')

    const hydrationFile = path.join(dataDir, 'pending-hydration', 'conv-child-1.json')
    expect(fs.existsSync(hydrationFile)).toBe(true)
    const hydration = JSON.parse(fs.readFileSync(hydrationFile, 'utf8')) as {
      systemMessage: string
      userMarkdown?: string
    }
    expect(hydration.systemMessage).toContain('Turn 1 Q')
    expect(hydration.systemMessage).not.toContain('Turn 2 Q')
    expect(hydration.systemMessage).toContain('Turn #1')
    expect(hydration.systemMessage).toContain(path.join(logDir, 'transcript.jsonl'))
    expect(hydration.systemMessage).toContain('step_index <= 1')
    expect(hydration.userMarkdown).toBeUndefined()

    // Rename, detach, and archive
    const renameRes = await router.dispatch('renameConversation', {
      conversationId: 'conv-child-1',
      title: '实验分支 A',
    })
    expect(renameRes.ok).toBe(true)

    await router.dispatch('detachBranch', { conversationId: 'conv-child-1' })
    expect(store.getClientState().detachedIds).toContain('conv-child-1')
    expect(store.getClientState().lineage['conv-child-1']).toBeUndefined()

    const archiveRes = await router.dispatch('archiveBranches', {
      conversationIds: ['conv-child-1'],
      mode: 'archive',
    })
    expect(archiveRes.ok).toBe(true)
    expect(calls.some((c) => c.method === 'UpdateConversation' && (c.body.annotations as { archived?: boolean }).archived === true)).toBe(true)
  })

  it('deletes only the targeted branch, handles 404 idempotently, and prunes only confirmed 404 conversations', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const store = new ThreadKitStore(dataDir)
    store.recordLineage({ childId: 'child-live', parentId: 'parent-live', forkTurnIndex: 1, createdAt: 10 })
    store.recordLineage({ childId: 'child-gone', parentId: 'parent-live', forkTurnIndex: 2, createdAt: 20 })
    store.recordLineage({ childId: 'child-500', parentId: 'parent-live', forkTurnIndex: 3, createdAt: 30 })

    const deletedIds: string[] = []
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const cid = String(body.conversationId || '')
      if (method === 'DeleteConversation') {
        deletedIds.push(cid)
        if (cid === 'child-gone') {
          return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
        }
        return new Response('{}', { status: 200 })
      }
      if (method === 'GetConversation') {
        if (cid === 'child-gone') {
          return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
        }
        if (cid === 'child-500') {
          return new Response(JSON.stringify({ message: 'temporary failure' }), { status: 500 })
        }
        return new Response(JSON.stringify({ id: cid }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const api = new ConversationServiceClient({
      lsAddress: '127.0.0.1:51000',
      csrfToken: 'tok',
      fetchImpl: fakeFetch,
    })
    const forkService = new ForkService({ store, api, appDataDir })

    // Prune should remove ONLY confirmed 404 ('child-gone'), never 200 or 500
    const pruned = await forkService.pruneDeletedConversations()
    expect(pruned).toEqual(['child-gone'])
    expect(store.getClientState().lineage['child-gone']).toBeUndefined()
    expect(store.getClientState().lineage['child-live']?.parentId).toBe('parent-live')
    expect(store.getClientState().lineage['child-500']?.parentId).toBe('parent-live')

    // Deleting a single branch calls DeleteConversation strictly on that branch and leaves parent intact
    const delRes = await forkService.archiveBranches(['child-live'], 'delete')
    expect(deletedIds).toEqual(['child-live'])
    expect(delRes.processedIds).toEqual(['child-live'])
    expect(delRes.failedIds).toEqual([])
    expect(store.getClientState().lineage['child-live']).toBeUndefined()
    expect(store.getClientState().lineage['child-500']?.parentId).toBe('parent-live')
  })

  it('preserves ancestor context on fork-of-fork and avoids sibling branch ordinal collisions after delete', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const rootId = 'conv-root-multi'
    const logDir = path.join(appDataDir, 'brain', rootId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nRoot objective\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Root plan finalized.' }),
      ].join('\n'),
      'utf8',
    )

    let seq = 1
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        return new Response(
          JSON.stringify({ id: body.conversationId, annotations: { title: '系统架构' } }),
          { status: 200 },
        )
      }
      if (method === 'CreateConversation') {
        return new Response(
          JSON.stringify({ conversation: { id: `conv-b-${seq++}`, annotations: { title: body.title } } }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    const b1 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    const b2 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    expect(b1.title).toBe('系统架构 · 分支 1')
    expect(b2.title).toBe('系统架构 · 分支 2')

    // Forking directly from b1 (before b1 even has its own transcript) must still inherit root context
    const g1 = await forkService.forkAtTurn({ sourceConversationId: b1.conversationId, turnIndex: 1 })
    const g1Hydration = store.readPendingHydration(g1.conversationId)
    expect(g1Hydration?.systemMessage).toContain('Root objective')
    expect(g1Hydration?.systemMessage).toContain('Root plan finalized.')
    expect(g1Hydration?.systemMessage.split(FORK_CONTEXT_END_MARKER)).toHaveLength(2)

    // Deleting Branch 1 and forking again from root must advance to 分支 3 (not duplicate 分支 2)
    await forkService.archiveBranches([b1.conversationId], 'delete')
    const b3 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    expect(b3.title).toBe('系统架构 · 分支 3')
  })

  it.each(['eligible checkpoint', 'damaged bootstrap'] as const)(
    'uses a single baseline when forking a branch with a %s',
    async (scenario) => {
      const dataDir = makeTempDir()
      const appDataDir = makeTempDir()
      const rootId = 'root'
      const transcriptPath = (id: string) =>
        path.join(appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')
      const writeTranscript = (id: string, steps: readonly object[]) => {
        const file = transcriptPath(id)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, steps.map((step) => JSON.stringify(step)).join('\n') + '\n', 'utf8')
      }
      writeTranscript(rootId, [
        { step_index: 0, type: 'USER_INPUT', content: 'Original question' },
        { step_index: 1, type: 'CHECKPOINT', content: 'Original compacted baseline' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Original selected conclusion' },
      ])

      let nextId = 1
      const fakeFetch = (async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        if (url.endsWith('/GetConversation')) {
          return Response.json({ id: body.conversationId, annotations: { title: 'Conversation' } })
        }
        return Response.json({ conversation: { id: `branch-${nextId++}`, annotations: { title: body.title } } })
      }) as typeof fetch
      const store = new ThreadKitStore(dataDir)
      const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
      const service = new ForkService({ store, api, appDataDir })
      const branch = await service.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
      const bootstrap = store.readPendingHydration(branch.conversationId)?.systemMessage ?? ''
      expect(bootstrap).toContain('Original selected conclusion')
      expect(store.getClientState().lineage[branch.conversationId]?.forkStepIndex).toBe(2)
      fs.rmSync(path.join(dataDir, 'pending-hydration', `${branch.conversationId}.json`))

      // The parent transcript grew within the original turn after the saved cutoff.
      fs.appendFileSync(transcriptPath(rootId), [
        JSON.stringify({ step_index: 3, type: 'CHECKPOINT', content: 'LATER_ROOT_CHECKPOINT' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: 'LATER_ROOT_REPLY' }),
      ].join('\n') + '\n', 'utf8')

      const compacted = scenario === 'eligible checkpoint'
      const sysMessage = compacted
        ? bootstrap
        : `${bootstrap.slice(0, bootstrap.indexOf(FORK_CONTEXT_END_MARKER))}DAMAGED_SENTINEL\n<truncated 1234 bytes>`
      writeTranscript(branch.conversationId, [
        { step_index: 0, type: 'USER_INPUT', content: 'Branch question' },
        { step_index: 1, type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n${sysMessage}\n</SYSTEM_MESSAGE>` },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Branch work before compaction' },
        ...(compacted ? [{ step_index: 3, type: 'CHECKPOINT', content: 'Branch checkpoint summarizes both conversations' }] : []),
        { step_index: 4, type: 'PLANNER_RESPONSE', content: 'Branch selected conclusion' },
        { step_index: 5, type: 'CHECKPOINT', content: 'LATER_BRANCH_CHECKPOINT' },
      ])

      const grandchild = await service.forkAtTurn({ sourceConversationId: branch.conversationId, turnIndex: 1 })
      const message = store.readPendingHydration(grandchild.conversationId)?.systemMessage ?? ''
      expect(message).toContain(transcriptPath(branch.conversationId))
      expect(message).toContain('step_index <= 4')
      expect(message).toContain('Branch selected conclusion')
      expect(message).not.toContain('LATER_')
      expect(message.split(FORK_CONTEXT_END_MARKER)).toHaveLength(2)
      expect(message.endsWith(FORK_CONTEXT_END_MARKER)).toBe(true)
      if (compacted) {
        expect(message).toContain('Branch checkpoint summarizes both conversations')
        expect(message).not.toContain('Branch work before compaction')
        expect(message).not.toContain('Inherited Ancestor Context')
        expect(message).not.toContain('Original selected conclusion')
      } else {
        expect(message).toContain('Inherited Ancestor Context')
        expect(message).toContain('Original compacted baseline')
        expect(message).toContain('Original selected conclusion')
        expect(message).toContain(transcriptPath(rootId))
        expect(message).toContain('step_index <= 2')
        expect(message).not.toContain('DAMAGED_SENTINEL')
        expect(message).not.toContain('<truncated ')
      }
    },
  )

  it('preserves lineage and bookmarks on archive, updates titleCache on rename, and rejects unsafe path-traversal IDs in rpc-router', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const rootId = 'conv-arch-root'
    const logDir = path.join(appDataDir, 'brain', rootId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nRoot prompt\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Root reply' }),
      ].join('\n'),
      'utf8',
    )

    let seq = 1
    let liveRootTitle = '原始标题'
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        const id = String(body.conversationId || '')
        return new Response(
          JSON.stringify({ id, annotations: { title: id === rootId ? liveRootTitle : '分支标题' } }),
          { status: 200 },
        )
      }
      if (method === 'CreateConversation') {
        const id = `conv-arch-child-${seq++}`
        return new Response(JSON.stringify({ conversation: { id, annotations: { title: body.title } } }), { status: 200 })
      }
      if (method === 'UpdateConversation') {
        if (body.conversationId === rootId && (body.annotations as { title?: string })?.title) {
          liveRootTitle = String((body.annotations as { title?: string }).title)
        }
        return new Response(JSON.stringify({ id: body.conversationId }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })
    const router = createRpcRouter({ store, forkService })

    // S-1: path traversal IDs must be rejected on every RPC endpoint
    for (const [action, params] of [
      ['forkAtTurn', { sourceConversationId: '../escape', turnIndex: 1 }],
      ['getConversationTurnsMeta', { conversationId: '../escape' }],
      ['renameConversation', { conversationId: 'a/b', title: 'X' }],
      ['detachBranch', { conversationId: '..\\win' }],
      ['toggleCollapse', { conversationId: '../bad' }],
      ['toggleBookmark', { conversationId: '../bad', turnIndex: 1 }],
      ['archiveBranches', { conversationIds: ['../bad'], mode: 'archive' }],
    ] as const) {
      const res = await router.dispatch(action, params)
      expect(res.ok, `Expected ${action} to reject unsafe conversationId`).toBe(false)
    }

    // Create child, bookmark it, then archive (L-4: archive MUST preserve lineage & bookmarks)
    const b1 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    store.toggleBookmark({
      conversationId: b1.conversationId,
      turnIndex: 1,
      label: '关键节点',
      excerpt: '摘要',
    })
    const archRes = await forkService.archiveBranches([b1.conversationId], 'archive')
    expect(archRes.processedIds).toEqual([b1.conversationId])
    expect(store.getClientState().lineage[b1.conversationId]?.parentId).toBe(rootId)
    expect(store.getClientState().bookmarks[b1.conversationId]).toHaveLength(1)

    // P-2 + C-5: renaming parent updates titleCache so ancestor reconstruction reflects new title (never raw UUID)
    await forkService.renameConversation(rootId, '重命名后的根标题')
    // Remove pending-hydration of b1 so fork-of-fork triggers ancestor reconstruction via resolveConversationTitle
    fs.rmSync(path.join(dataDir, 'pending-hydration', `${b1.conversationId}.json`), { force: true })
    const g1 = await forkService.forkAtTurn({ sourceConversationId: b1.conversationId, turnIndex: 1 })
    const g1Hydration = store.readPendingHydration(g1.conversationId)
    expect(g1Hydration?.systemMessage).toContain('重命名后的根标题')
    expect(g1Hydration?.systemMessage).not.toContain(`"${rootId}"`)

    // Permanent delete removes lineage and bookmarks
    await forkService.archiveBranches([b1.conversationId], 'delete')
    expect(store.getClientState().lineage[b1.conversationId]).toBeUndefined()
    expect(store.getClientState().bookmarks[b1.conversationId]).toBeUndefined()
  })

  it('reconciles missing lineage edges from official metadata.tags, avoids orphan resurrection loop (H-1), skips known live IDs during prune (M-4), and falls back when CreateConversation rejects model (H-4)', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const listCalls: Array<Record<string, unknown>> = []
    const getCalls: string[] = []
    const createModels: Array<unknown> = []

    const logDir = path.join(appDataDir, 'brain', 'root-host', '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nCheck model\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'legacy-retired-model', content: 'OK' }),
      ].join('\n'),
      'utf8',
    )

    let parentDeleted = false
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'ListConversations') {
        listCalls.push(body)
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: 'child-recovered',
                annotations: { title: '恢复的分支' },
                metadata: {
                  createTime: '2026-12-01T01:00:00Z',
                  tags: ['thread-kit:fork', 'fork-parent:root-host', 'fork-turn:4'],
                },
              },
              {
                id: 'child-detached',
                annotations: { title: '已解绑分支' },
                metadata: {
                  createTime: '2026-12-01T01:05:00Z',
                  tags: ['thread-kit:fork', 'fork-parent:root-host', 'fork-turn:2'],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (method === 'GetConversation') {
        const cid = String(body.conversationId || '')
        getCalls.push(cid)
        if (cid === 'root-host' && parentDeleted) {
          return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
        }
        return new Response(JSON.stringify({ id: cid, annotations: { title: '根会话' } }), { status: 200 })
      }
      if (method === 'CreateConversation') {
        createModels.push(body.model ?? null)
        if (body.model === 'legacy-retired-model') {
          return new Response(JSON.stringify({ message: 'Unknown model: legacy-retired-model' }), { status: 400 })
        }
        return new Response(
          JSON.stringify({ conversation: { id: 'child-fallback-model', annotations: { title: body.title } } }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    store.detachConversation('child-detached')
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    // 1. Recover missing lineage from real metadata.tags & skip known live IDs on prune (M-4)
    const firstSync = await forkService.syncLineageWithLiveIds()
    expect(firstSync.added).toBe(1)
    expect(listCalls[0]?.tags).toEqual(['thread-kit:fork'])
    expect(store.getClientState().lineage['child-recovered']).toMatchObject({
      childId: 'child-recovered',
      parentId: 'root-host',
      forkTurnIndex: 4,
    })
    expect(store.getClientState().lineage['child-detached']).toBeUndefined()

    await forkService.pruneDeletedConversations(firstSync.liveIds)
    expect(getCalls).toEqual(['root-host']) // child-recovered & child-detached were already in liveIds!

    // 2. H-1: Parent gets deleted -> pruned once -> orphan child-recovered marked detached -> next sync does NOT resurrect it
    parentDeleted = true
    const pruned = await forkService.pruneDeletedConversations(firstSync.liveIds)
    expect(pruned).toEqual(['root-host'])
    expect(store.getClientState().lineage['child-recovered']).toBeUndefined()
    expect(store.getClientState().detachedIds).toContain('child-recovered')

    const secondSync = await forkService.syncLineageWithLiveIds()
    expect(secondSync.added).toBe(0)
    expect(store.getClientState().lineage['child-recovered']).toBeUndefined()

    // 3. H-4: CreateConversation rejects retired model with 400 -> automatic fallback retry without model succeeds
    parentDeleted = false
    const forked = await forkService.forkAtTurn({ sourceConversationId: 'root-host', turnIndex: 1 })
    expect(forked.conversationId).toBe('child-fallback-model')
    expect(createModels).toEqual(['legacy-retired-model', null])
  })

  it('resolves exact real turn index from response hints when lazy-loaded UI submits a stale DOM index', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const srcId = 'conv-lazy-10'
    const logDir = path.join(appDataDir, 'brain', srcId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    const lines: string[] = []
    for (let t = 1; t <= 10; t++) {
      lines.push(JSON.stringify({ step_index: t * 2, type: 'USER_INPUT', content: `<USER_REQUEST>\nPrompt #${t}\n</USER_REQUEST>` }))
      lines.push(JSON.stringify({ step_index: t * 2 + 1, type: 'PLANNER_RESPONSE', content: `Detailed solution for step ${t} concluding architecture check ${t}.` }))
    }
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.join('\n'), 'utf8')

    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        return new Response(JSON.stringify({ id: srcId, annotations: { title: '长会话测试' } }), { status: 200 })
      }
      if (method === 'CreateConversation') {
        return new Response(JSON.stringify({ conversation: { id: 'conv-lazy-branch-1', annotations: { title: body.title } } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    // Frontend only saw 2 lazy-loaded turns and sent stale turnIndex=2, plus text hints from real Turn #10
    const forked = await forkService.forkAtTurn({
      sourceConversationId: srcId,
      turnIndex: 2,
      responseHeadHint: 'Detailed solution for step 10',
      responseTailHint: 'concluding architecture check 10.',
      userHint: 'Prompt #10',
    })
    expect(forked.forkTurnIndex).toBe(10)

    const hydration = store.readPendingHydration(forked.conversationId)
    expect(hydration?.systemMessage).toContain('Prompt #1')
    expect(hydration?.systemMessage).toContain('Prompt #10')
    expect(hydration?.systemMessage).toContain('concluding architecture check 10.')
  })

  it('prefers untruncated transcript_full.jsonl over compact transcript.jsonl when building pending hydration', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const srcId = 'conv-full-vs-compact'
    const logDir = path.join(appDataDir, 'brain', srcId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })

    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n分析全部模块\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '开头内容\n<truncated 3267 bytes>\n末尾片段' }),
      ].join('\n'),
      'utf8',
    )
    fs.writeFileSync(
      path.join(logDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n分析全部模块\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '开头内容\n完整的中间细节段落，绝对没有任何截断。\n末尾片段' }),
      ].join('\n'),
      'utf8',
    )

    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        return new Response(JSON.stringify({ id: srcId, annotations: { title: '全文测试' } }), { status: 200 })
      }
      if (method === 'CreateConversation') {
        return new Response(JSON.stringify({ conversation: { id: 'conv-full-child', annotations: { title: body.title } } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    const forked = await forkService.forkAtTurn({ sourceConversationId: srcId, turnIndex: 1 })
    const hydration = store.readPendingHydration(forked.conversationId)
    expect(hydration?.systemMessage).toContain('完整的中间细节段落')
    expect(hydration?.systemMessage).not.toContain('<truncated')
  })

  it('falls back to pending-hydration when source branch already has USER_INPUT in transcript before SessionStart delivery', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const branchId = 'conv-branch-started'
    const logDir = path.join(appDataDir, 'brain', branchId, '.system_generated', 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    // Host wrote Step 0 USER_INPUT before SessionStart delivered SYSTEM_MESSAGE
    fs.writeFileSync(
      path.join(logDir, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nContinue work\n</USER_REQUEST>' })}\n`,
      'utf8',
    )

    const store = new ThreadKitStore(dataDir)
    store.writePendingHydration({
      conversationId: branchId,
      sourceConversationId: 'missing-parent',
      sourceTitle: 'Detached Root',
      forkTurnIndex: 5,
      systemMessage: 'This conversation was forked from conversation missing-parent right after Turn #5.\n\nUNDELIVERED_ANCESTOR_FACT\n\n<!-- thread-kit:fork-end -->',
      createdAt: 1000,
    })

    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        return new Response(JSON.stringify({ id: branchId, annotations: { title: '半启动分支' } }), { status: 200 })
      }
      if (method === 'CreateConversation') {
        return new Response(JSON.stringify({ conversation: { id: 'conv-grandchild-from-pending', annotations: { title: body.title } } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    const grandchild = await forkService.forkAtTurn({ sourceConversationId: branchId, turnIndex: 1 })
    const hydration = store.readPendingHydration(grandchild.conversationId)
    expect(hydration?.systemMessage).toContain('UNDELIVERED_ANCESTOR_FACT')
  })
})
