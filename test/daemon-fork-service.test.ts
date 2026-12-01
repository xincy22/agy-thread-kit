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
})
