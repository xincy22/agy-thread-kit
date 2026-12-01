import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Turn 1 A' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\nTurn 2 Q\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Turn 2 A' }),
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

    const hydrationFile = path.join(dataDir, 'pending-hydration', 'conv-child-1.json')
    expect(fs.existsSync(hydrationFile)).toBe(true)
    const hydration = JSON.parse(fs.readFileSync(hydrationFile, 'utf8')) as {
      systemMessage: string
      userMarkdown: string
    }
    expect(hydration.systemMessage).toContain('Turn 1 Q')
    expect(hydration.systemMessage).not.toContain('Turn 2 Q')
    expect(hydration.userMarkdown).toContain('Turn #1')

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

    // Deleting Branch 1 and forking again from root must advance to 分支 3 (not duplicate 分支 2)
    await forkService.archiveBranches([b1.conversationId], 'delete')
    const b3 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    expect(b3.title).toBe('系统架构 · 分支 3')
  })

  it('returns chronological inherited history across multi-level forks and falls back to snapshot after parent transcript removal', async () => {
    const dataDir = makeTempDir()
    const appDataDir = makeTempDir()
    const rootId = 'conv-hist-root'
    const writeTranscript = (cid: string, lines: object[]) => {
      const dir = path.join(appDataDir, 'brain', cid, '.system_generated', 'logs')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'transcript.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n'),
        'utf8',
      )
    }

    writeTranscript(rootId, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nRoot turn 1\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Root reply 1', tool_calls: [{ name: 'read_file' }] },
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\nRoot turn 2\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Root reply 2' },
    ])

    let seq = 1
    const titles: Record<string, string> = { [rootId]: 'UI 重新设计' }
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const method = url.split('/').pop() ?? ''
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (method === 'GetConversation') {
        const id = String(body.conversationId || '')
        return new Response(JSON.stringify({ id, annotations: { title: titles[id] || 'Untitled' } }), { status: 200 })
      }
      if (method === 'CreateConversation') {
        const id = `conv-hist-child-${seq++}`
        titles[id] = String(body.title || 'Untitled')
        return new Response(JSON.stringify({ conversation: { id, annotations: { title: titles[id] } } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const store = new ThreadKitStore(dataDir)
    const api = new ConversationServiceClient({ lsAddress: '127.0.0.1:51000', csrfToken: 'tok', fetchImpl: fakeFetch })
    const forkService = new ForkService({ store, api, appDataDir })

    // 1-level fork at Turn #1
    const b1 = await forkService.forkAtTurn({ sourceConversationId: rootId, turnIndex: 1 })
    const h1 = await forkService.getInheritedHistory(b1.conversationId)
    expect(h1).not.toBeNull()
    expect(h1?.parentTitle).toBe('UI 重新设计')
    expect(h1?.hydrated).toBe(false)
    expect(h1?.turns).toHaveLength(1)
    expect(h1?.turns[0].userText).toBe('Root turn 1')
    expect(h1?.turns[0].assistantText).toBe('Root reply 1')
    expect(h1?.turns[0].toolNames).toEqual(['read_file'])

    // Add 1 turn to b1 and create 2-level grandchild fork
    writeTranscript(b1.conversationId, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nBranch 1 turn\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Branch 1 reply' },
    ])
    const g1 = await forkService.forkAtTurn({ sourceConversationId: b1.conversationId, turnIndex: 1 })
    const h2 = await forkService.getInheritedHistory(g1.conversationId)
    expect(h2?.turns).toHaveLength(2)
    expect(h2?.turns[0].userText).toBe('Root turn 1')
    expect(h2?.turns[0].sourceConversationId).toBe(rootId)
    expect(h2?.turns[1].userText).toBe('Branch 1 turn')
    expect(h2?.turns[1].sourceConversationId).toBe(b1.conversationId)

    // Even if root & parent transcripts are removed from disk, snapshot preserves full readable history
    fs.rmSync(path.join(appDataDir, 'brain', rootId), { recursive: true, force: true })
    fs.rmSync(path.join(appDataDir, 'brain', b1.conversationId), { recursive: true, force: true })
    const h2Fallback = await forkService.getInheritedHistory(g1.conversationId)
    expect(h2Fallback?.turns).toHaveLength(2)
    expect(h2Fallback?.turns[0].userText).toBe('Root turn 1')
    expect(h2Fallback?.turns[1].userText).toBe('Branch 1 turn')

    // Deleting g1 cleans up its history snapshot file too
    const snapPath = path.join(dataDir, 'history-snapshots', `${g1.conversationId}.json`)
    expect(fs.existsSync(snapPath)).toBe(true)
    await forkService.archiveBranches([g1.conversationId], 'delete')
    expect(fs.existsSync(snapPath)).toBe(false)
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

    const hist = await forkService.getInheritedHistory(forked.conversationId)
    expect(hist?.turns).toHaveLength(10)
    expect(hist?.turns[0].userText).toBe('Prompt #1')
    expect(hist?.turns[9].userText).toBe('Prompt #10')
  })

  it('prefers untruncated transcript_full.jsonl over compact transcript.jsonl when loading inherited history', async () => {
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

    const store = new ThreadKitStore(dataDir)
    store.recordLineage({ childId: 'conv-full-child', parentId: srcId, forkTurnIndex: 1, createdAt: 10 })
    const api = new ConversationServiceClient({ lsAddress: '', csrfToken: '' })
    const forkService = new ForkService({ store, api, appDataDir })

    const hist = await forkService.getInheritedHistory('conv-full-child')
    expect(hist?.turns).toHaveLength(1)
    expect(hist?.turns[0].assistantText).toContain('完整的中间细节段落')
    expect(hist?.turns[0].assistantText).not.toContain('<truncated')
  })
})
