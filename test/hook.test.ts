import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handleHookEvent, resolveHookEvent } from '../src/hook/main.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-hook-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('hook/main', () => {
  it('consumes pending hydration once and remains idempotent across subsequent turns', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-123'
    const pendingDir = path.join(dir, 'pending-hydration')
    fs.mkdirSync(pendingDir, { recursive: true })
    fs.writeFileSync(
      path.join(pendingDir, `${convId}.json`),
      JSON.stringify({
        conversationId: convId,
        sourceConversationId: 'parent-1',
        sourceTitle: 'Root',
        forkTurnIndex: 2,
        systemMessage: 'Inherited context up to turn 2',
        userMarkdown: '> Forked from Root',
        createdAt: 1000,
      }),
      'utf8',
    )

    expect(resolveHookEvent('session-start', undefined)).toBe('SessionStart')
    expect(resolveHookEvent(undefined, 'PreInvocation')).toBe('PreInvocation')

    const first = handleHookEvent('SessionStart', { conversationId: convId }, { dataDir: dir, now: 2000 })
    expect(first.injectSteps).toHaveLength(1)
    expect(first.injectSteps?.[0].systemMessage.systemMessage).toBe('Inherited context up to turn 2')
    expect(first.injectSteps?.[0].systemMessage.metadata?.user_markdown).toBe('> Forked from Root')

    // Second invocation (PreInvocation) must not re-inject
    const second = handleHookEvent('PreInvocation', { conversationId: convId }, { dataDir: dir, now: 3000 })
    expect(second).toEqual({})
    expect(fs.existsSync(path.join(dir, 'pending-hydration', `${convId}.json`))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'hydrated', `${convId}.done`))).toBe(true)
  })

  it('fails open on invalid conversation IDs or missing pending files', () => {
    const dir = makeTempDir()
    expect(handleHookEvent('PreInvocation', { conversationId: '../bad' }, { dataDir: dir })).toEqual({})
    expect(handleHookEvent('PreInvocation', { conversationId: 'clean-conv' }, { dataDir: dir })).toEqual({})
  })
})
