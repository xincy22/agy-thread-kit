import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FORK_CONTEXT_MARKER } from '../src/core/transcript.ts'
import { handleHookEvent, resolveHookEvent } from '../src/hook/main.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-hook-'))
  tempDirs.push(dir)
  return dir
}

function writePending(dir: string, convId: string, systemMessage: string, createdAt = 1000): string {
  const pendingDir = path.join(dir, 'pending-hydration')
  fs.mkdirSync(pendingDir, { recursive: true })
  const full = path.join(pendingDir, `${convId}.json`)
  fs.writeFileSync(
    full,
    JSON.stringify({
      conversationId: convId,
      sourceConversationId: 'parent-1',
      sourceTitle: 'Root',
      forkTurnIndex: 2,
      systemMessage,
      createdAt,
    }),
    'utf8',
  )
  return full
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('hook/main', () => {
  it('emits pure systemMessage (no metadata.user_markdown), confirms SessionStart via transcript, and never double-injects', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-123'
    const msg = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #2.`
    const pendingPath = writePending(dir, convId, msg)
    const transcriptPath = path.join(dir, 'transcript.jsonl')

    expect(resolveHookEvent('session-start', undefined)).toBe('SessionStart')
    expect(resolveHookEvent(undefined, 'PreInvocation')).toBe('PreInvocation')

    // 1. SessionStart emits pure systemMessage without metadata.user_markdown and keeps pending until confirmed
    const first = handleHookEvent(
      'SessionStart',
      { conversationId: convId, transcriptPath },
      { dataDir: dir, now: 2000 },
    )
    expect(first.injectSteps).toHaveLength(1)
    expect(first.injectSteps?.[0].systemMessage.systemMessage).toBe(msg)
    expect('metadata' in (first.injectSteps?.[0].systemMessage ?? {})).toBe(false)
    expect(fs.existsSync(pendingPath)).toBe(true)

    // 2. Host writes the SessionStart step into transcript.jsonl -> PreInvocation confirms and seals .done cleanly
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n${msg}\n</SYSTEM_MESSAGE>` })}\n`,
      'utf8',
    )
    const second = handleHookEvent(
      'PreInvocation',
      { conversationId: convId, transcriptPath },
      { dataDir: dir, now: 3000 },
    )
    expect(second).toEqual({})
    expect(fs.existsSync(pendingPath)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'hydrated', `${convId}.done`))).toBe(true)
  })

  it('rescues silently dropped SessionStart injections on PreInvocation and stays idempotent afterwards', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-rescue'
    const msg = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #4.`
    const pendingPath = writePending(dir, convId, msg)
    const transcriptPath = path.join(dir, 'transcript.jsonl')
    // Transcript only has USER_INPUT (simulating Antigravity silently dropping SessionStart)
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' })}\n`,
      'utf8',
    )

    const s1 = handleHookEvent('SessionStart', { conversationId: convId, transcriptPath }, { dataDir: dir, now: 1000 })
    expect(s1.injectSteps).toHaveLength(1)
    expect(fs.existsSync(pendingPath)).toBe(true)

    // PreInvocation detects marker missing in transcript -> rescues injection once & seals .done
    const p1 = handleHookEvent('PreInvocation', { conversationId: convId, transcriptPath }, { dataDir: dir, now: 2000 })
    expect(p1.injectSteps).toHaveLength(1)
    expect(p1.injectSteps?.[0].systemMessage.systemMessage).toBe(msg)
    expect(fs.existsSync(pendingPath)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'hydrated', `${convId}.done`))).toBe(true)

    // Subsequent PreInvocation returns {}
    const p2 = handleHookEvent('PreInvocation', { conversationId: convId, transcriptPath }, { dataDir: dir, now: 3000 })
    expect(p2).toEqual({})
  })

  it('respects atomic lockfile under concurrent invocation and preserves unconsumed pending files beyond 30 days', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-lock'
    const msg = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #1.`
    const pendingPath = writePending(dir, convId, msg)

    // Active lock blocks concurrent consumption
    const lockPath = path.join(dir, 'pending-hydration', `${convId}.lock`)
    fs.writeFileSync(lockPath, '99999:5000\n', 'utf8')
    const blocked = handleHookEvent('PreInvocation', { conversationId: convId }, { dataDir: dir, now: Date.now() })
    expect(blocked).toEqual({})
    expect(fs.existsSync(pendingPath)).toBe(true)
    fs.rmSync(lockPath, { force: true })

    // Even 45 days later, SessionStart pruning must NOT delete unconsumed pending-hydration files
    const oldPending = writePending(dir, 'dormant-branch', msg)
    const oldDoneDir = path.join(dir, 'hydrated')
    fs.mkdirSync(oldDoneDir, { recursive: true })
    const oldDone = path.join(oldDoneDir, 'ancient.done')
    fs.writeFileSync(oldDone, 'done\n', 'utf8')
    const fortyFiveDaysMs = 45 * 24 * 60 * 60 * 1000
    const hundredDaysMs = 100 * 24 * 60 * 60 * 1000
    const now = Date.now()
    fs.utimesSync(oldPending, new Date(now - fortyFiveDaysMs), new Date(now - fortyFiveDaysMs))
    fs.utimesSync(oldDone, new Date(now - hundredDaysMs), new Date(now - hundredDaysMs))

    handleHookEvent('SessionStart', { conversationId: 'unrelated-conv' }, { dataDir: dir, now })
    expect(fs.existsSync(oldPending)).toBe(true)
    expect(fs.existsSync(oldDone)).toBe(false)
  })

  it('does not falsely treat a USER_INPUT quoting the fork marker phrase as already injected (H-3)', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-user-quote'
    const msg = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #2.`
    writePending(dir, convId, msg)
    const transcriptPath = path.join(dir, 'transcript.jsonl')
    // User pasted logs containing the exact marker phrase in their very first message before hook ran
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\nWhy did logs say "${FORK_CONTEXT_MARKER}conversation parent-1"?\n</USER_REQUEST>`,
      })}\n`,
      'utf8',
    )

    const out = handleHookEvent('SessionStart', { conversationId: convId, transcriptPath }, { dataDir: dir, now: 1000 })
    expect(out.injectSteps).toHaveLength(1)
    expect(out.injectSteps?.[0].systemMessage.systemMessage).toBe(msg)
  })

  it('fails open on invalid conversation IDs or missing pending files', () => {
    const dir = makeTempDir()
    expect(handleHookEvent('PreInvocation', { conversationId: '../bad' }, { dataDir: dir })).toEqual({})
    expect(handleHookEvent('PreInvocation', { conversationId: 'clean-conv' }, { dataDir: dir })).toEqual({})
  })
})
