import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_HYDRATION_BYTES,
  FORK_CONTEXT_END_MARKER,
  FORK_CONTEXT_MARKER,
  HOST_TRUNCATION_MARKER,
} from '../src/core/transcript.ts'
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

  it.each([
    { reason: 'host truncation', footer: FORK_CONTEXT_END_MARKER, loggedTail: `\n${FORK_CONTEXT_END_MARKER}\n<truncated 123 bytes>` },
    { reason: 'missing footer', footer: FORK_CONTEXT_END_MARKER, loggedTail: '' },
    { reason: 'legacy host truncation', footer: '', loggedTail: '\n<truncated 123 bytes>' },
  ])('rescues a SessionStart injection with $reason and waits for a complete log before sealing', ({ footer, loggedTail }) => {
    const dir = makeTempDir()
    const convId = 'incomplete-session-start'
    const context = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #2.\n\nSelected reply.`
    const message = footer ? `${context}\n\n${footer}` : context
    const pendingPath = writePending(dir, convId, message)
    const donePath = path.join(dir, 'hydrated', `${convId}.done`)
    const transcriptPath = path.join(dir, 'transcript.jsonl')
    const payload = { conversationId: convId, transcriptPath }

    expect(handleHookEvent('SessionStart', payload, { dataDir: dir, now: 1000 })
      .injectSteps?.[0].systemMessage.systemMessage).toBe(message)
    fs.writeFileSync(transcriptPath, `${JSON.stringify({
      step_index: 1,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n${context}${loggedTail}\n</SYSTEM_MESSAGE>`,
    })}\n`, 'utf8')

    const rescue = handleHookEvent('PreInvocation', payload, { dataDir: dir, now: 2000 })
    expect(rescue.injectSteps?.[0].systemMessage.systemMessage).toBe(message)
    expect(fs.existsSync(donePath)).toBe(false)
    expect(fs.existsSync(pendingPath)).toBe(true)
    expect(handleHookEvent('PreInvocation', payload, { dataDir: dir, now: 3000 })).toEqual({})
    expect(fs.existsSync(donePath)).toBe(false)

    fs.appendFileSync(transcriptPath, `${JSON.stringify({
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n${message}\n</SYSTEM_MESSAGE>`,
    })}\n`, 'utf8')
    expect(handleHookEvent('PreInvocation', payload, { dataDir: dir, now: 4000 })).toEqual({})
    expect(fs.existsSync(donePath)).toBe(true)
    expect(fs.existsSync(pendingPath)).toBe(false)
  })

  it.each(['', `\n\n${FORK_CONTEXT_END_MARKER}`])('clamps oversized pending context while keeping its header and tail', (footer) => {
    const dir = makeTempDir()
    const convId = 'oversized-pending'
    const header = `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #2.`
    const tail = `最后的结论 🧭${footer}`
    const message = `${header}\n\n${'历史🧭'.repeat(6500)}\n\n${tail}`
    expect(Buffer.byteLength(message, 'utf8')).toBeGreaterThan(60_000)
    writePending(dir, convId, message)

    const output = handleHookEvent('SessionStart', { conversationId: convId }, { dataDir: dir, now: 1000 })
    const injected = output.injectSteps?.[0].systemMessage.systemMessage ?? ''
    expect(injected.startsWith(header)).toBe(true)
    expect(injected.endsWith(tail)).toBe(true)
    expect(Buffer.byteLength(injected, 'utf8')).toBeLessThanOrEqual(DEFAULT_MAX_HYDRATION_BYTES)
    expect(injected).not.toContain(HOST_TRUNCATION_MARKER)
    expect(injected).not.toMatch(/[\uD800-\uDFFF]/u)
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

  it('confirms delivery when quoted truncation text appears inside prose and prefers transcript_full.jsonl over compact truncated transcript.jsonl', () => {
    const dir = makeTempDir()
    const convId = 'child-conv-quoted-trunc'
    const msg = [
      `${FORK_CONTEXT_MARKER}conversation parent-1 right after Turn #2.`,
      'We investigated why Antigravity showed `<truncated 28492 bytes>` earlier.',
      FORK_CONTEXT_END_MARKER,
    ].join('\n\n')
    const pendingPath = writePending(dir, convId, msg)
    const compactPath = path.join(dir, 'transcript.jsonl')
    const fullPath = path.join(dir, 'transcript_full.jsonl')

    // Compact transcript.jsonl has truncated_fields: ['content'], while transcript_full.jsonl has the intact payload
    fs.writeFileSync(
      compactPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        truncated_fields: ['content'],
        content: `<SYSTEM_MESSAGE>\n${FORK_CONTEXT_MARKER}conversation parent-1...\n<truncated 1200 bytes>\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    )
    fs.writeFileSync(
      fullPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n${msg}\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    )

    const out = handleHookEvent(
      'PreInvocation',
      { conversationId: convId, transcriptPath: compactPath },
      { dataDir: dir, now: 2000 },
    )
    expect(out).toEqual({})
    expect(fs.existsSync(pendingPath)).toBe(false)
    expect(fs.existsSync(path.join(dir, 'hydrated', `${convId}.done`))).toBe(true)
  })

  it('fails open on invalid conversation IDs or missing pending files', () => {
    const dir = makeTempDir()
    expect(handleHookEvent('PreInvocation', { conversationId: '../bad' }, { dataDir: dir })).toEqual({})
    expect(handleHookEvent('PreInvocation', { conversationId: 'clean-conv' }, { dataDir: dir })).toEqual({})
  })
})
