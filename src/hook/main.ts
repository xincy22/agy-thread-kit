/**
 * Antigravity 生命周期 Hook 处理器（`SessionStart` / `PreInvocation`）。
 *
 * 职责与可靠性保证：
 * 1. 非分叉会话快速路径：按 `conversationId` 直查 pending 文件，不存在立即返回 `{}`；
 * 2. 纯 `systemMessage` 注入（不附带易被宿主静默丢弃的 `metadata.user_markdown`）；
 * 3. 文件锁防并发竞态（TOCTOU）+ 轨迹落盘确认幂等：
 *    - `SessionStart` 阶段发射注入但保留 pending 并记入 `.claim`，使同父兄弟分支尽可能共享 Step-0 前缀缓存；
 *    - `PreInvocation` 阶段先核验 `transcriptPath` 是否已实际写入分叉上下文：
 *      - 若已落盘 -> 确认成功，写 `.done` 并清理 pending 与 `.claim`，返回 `{}`（绝不重复注入）；
 *      - 若 `SessionStart` 被宿主版本静默丢弃（轨迹中未见标记）-> 由 `PreInvocation` 兜底注入一次并落 `.done`。
 */

import fs from 'node:fs'
import path from 'node:path'
import { FORK_CONTEXT_MARKER } from '../core/transcript.ts'
import { isSafeConversationId, type PendingHydration } from '../core/types.ts'
import {
  resolveCandidateAppDataDirs,
  resolveCandidateDataDirs,
  writeFileAtomicSync,
} from '../daemon/platform.ts'

export interface HookInputPayload {
  readonly hookEventName?: string
  readonly conversationId?: string
  readonly conversation_id?: string
  readonly transcriptPath?: string
  readonly transcript_path?: string
}

export interface InjectedSystemStep {
  readonly systemMessage: {
    readonly systemMessage: string
  }
}

export interface HookOutputPayload {
  readonly injectSteps?: readonly InjectedSystemStep[]
}

export type SupportedHookEvent = 'SessionStart' | 'PreInvocation'

interface HydrationClaim {
  readonly triedSessionStart?: boolean
  readonly triedPreInvocation?: boolean
  readonly at?: number
}

const STALE_DONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
const STALE_LOCK_MAX_AGE_MS = 15 * 1000
const STALE_CLAIM_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function resolveHookEvent(
  cliArg: string | undefined,
  payloadEvent: string | undefined,
): SupportedHookEvent | undefined {
  const raw = (payloadEvent ?? cliArg ?? '').trim().toLowerCase()
  if (raw === 'sessionstart' || raw === 'session-start') return 'SessionStart'
  if (raw === 'preinvocation' || raw === 'pre-invocation') return 'PreInvocation'
  return undefined
}

function pruneStaleMarkers(dataDir: string, now: number): void {
  // 绝不误删用户长期未打开分支的 pending-hydration/*.json；仅清理过期 .done 与孤儿锁/认领文件
  const hydratedDir = path.join(dataDir, 'hydrated')
  try {
    if (fs.existsSync(hydratedDir)) {
      for (const entry of fs.readdirSync(hydratedDir)) {
        const full = path.join(hydratedDir, entry)
        try {
          const stat = fs.statSync(full)
          if (stat.isFile() && now - stat.mtimeMs > STALE_DONE_MAX_AGE_MS) {
            fs.rmSync(full, { force: true })
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  const pendingDir = path.join(dataDir, 'pending-hydration')
  try {
    if (fs.existsSync(pendingDir)) {
      for (const entry of fs.readdirSync(pendingDir)) {
        if (!entry.endsWith('.lock') && !entry.endsWith('.claim.json')) continue
        const full = path.join(pendingDir, entry)
        try {
          const stat = fs.statSync(full)
          const limit = entry.endsWith('.lock') ? STALE_LOCK_MAX_AGE_MS : STALE_CLAIM_MAX_AGE_MS
          if (stat.isFile() && now - stat.mtimeMs > limit) {
            fs.rmSync(full, { force: true })
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

function sleepSyncMs(ms: number): void {
  try {
    const arr = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(arr, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      // brief bounded fallback wait
    }
  }
}

function acquireFileLock(lockPath: string, now: number): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeSync(fd, `${process.pid}:${now}\n`)
      } finally {
        fs.closeSync(fd)
      }
      return true
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'EEXIST') return false
      try {
        const stat = fs.statSync(lockPath)
        if (now - stat.mtimeMs > STALE_LOCK_MAX_AGE_MS) {
          fs.rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (attempt < 4) {
        sleepSyncMs(15 * (attempt + 1))
        continue
      }
      return false
    }
  }
  return false
}

function releaseFileLock(lockPath: string): void {
  try {
    fs.rmSync(lockPath, { force: true })
  } catch {
    // ignore
  }
}

function readClaim(claimPath: string): HydrationClaim | null {
  try {
    if (!fs.existsSync(claimPath)) return null
    const parsed = JSON.parse(fs.readFileSync(claimPath, 'utf8')) as HydrationClaim
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function cleanupPendingAcrossDirs(conversationId: string, candidateDirs: readonly string[]): void {
  for (const d of candidateDirs) {
    for (const rel of [
      path.join('pending-hydration', `${conversationId}.json`),
      path.join('pending-hydration', `${conversationId}.claim.json`),
    ]) {
      try {
        fs.rmSync(path.join(d, rel), { force: true })
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 按 JSONL 逐行核验轨迹文件是否已真实写入分叉注入的 `SYSTEM_MESSAGE` 步骤。
 * 严格排除 `USER_INPUT` 与 `GENERIC` 工具输出，避免用户首条消息提及标记短语时误判吞掉上下文。
 */
function transcriptAlreadyContainsForkContext(
  conversationId: string,
  expectedSourceId: string,
  explicitTranscriptPath?: string,
  allowDefaultAppScan = true,
): boolean {
  const candidates: string[] = []
  if (explicitTranscriptPath && explicitTranscriptPath.trim()) {
    const resolved = path.resolve(explicitTranscriptPath.trim())
    candidates.push(resolved)
    if (path.basename(resolved) === 'transcript.jsonl') {
      candidates.push(path.join(path.dirname(resolved), 'transcript_full.jsonl'))
    }
  }
  if (allowDefaultAppScan) {
    for (const base of resolveCandidateAppDataDirs()) {
      const logsDir = path.join(base, 'brain', conversationId, '.system_generated', 'logs')
      candidates.push(path.join(logsDir, 'transcript.jsonl'))
      candidates.push(path.join(logsDir, 'transcript_full.jsonl'))
    }
  }

  const cleanSourceId = expectedSourceId.trim()
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue
      const text = fs.readFileSync(filePath, 'utf8')
      if (!text.includes(FORK_CONTEXT_MARKER)) continue
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        let step: { type?: unknown; content?: unknown }
        try {
          step = JSON.parse(line) as { type?: unknown; content?: unknown }
        } catch {
          continue
        }
        if (step.type !== 'SYSTEM_MESSAGE') continue
        const content = typeof step.content === 'string' ? step.content : ''
        if (!content.includes(FORK_CONTEXT_MARKER)) continue
        if (cleanSourceId && !content.includes(cleanSourceId)) continue
        return true
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return false
}

function findPendingFile(
  conversationId: string,
  candidateDirs: readonly string[],
): { dir: string; pendingPath: string } | null {
  for (const dir of candidateDirs) {
    const pendingPath = path.join(dir, 'pending-hydration', `${conversationId}.json`)
    if (fs.existsSync(pendingPath)) {
      return { dir, pendingPath }
    }
  }
  return null
}

function tryConsumePendingHydration(
  event: SupportedHookEvent,
  conversationId: string,
  candidateDirs: readonly string[],
  now: number,
  explicitTranscriptPath?: string,
  allowDefaultAppScan = true,
): PendingHydration | null {
  // 快速路径：非分叉对话或已清理分支无 pending 文件，直接 O(1) 返回
  const found = findPendingFile(conversationId, candidateDirs)
  if (!found) return null

  const { dir, pendingPath } = found
  const lockPath = path.join(dir, 'pending-hydration', `${conversationId}.lock`)
  const claimPath = path.join(dir, 'pending-hydration', `${conversationId}.claim.json`)
  const donePath = path.join(dir, 'hydrated', `${conversationId}.done`)

  if (!acquireFileLock(lockPath, now)) {
    return null
  }

  try {
    // 任意候选目录已有 .done 标记时，清理残留 pending 并退出
    for (const d of candidateDirs) {
      if (fs.existsSync(path.join(d, 'hydrated', `${conversationId}.done`))) {
        cleanupPendingAcrossDirs(conversationId, candidateDirs)
        return null
      }
    }

    if (!fs.existsSync(pendingPath)) return null

    const raw = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as Partial<PendingHydration>
    if (typeof raw?.systemMessage !== 'string' || !raw.systemMessage.trim()) {
      cleanupPendingAcrossDirs(conversationId, candidateDirs)
      return null
    }
    const sourceConversationId = String(raw.sourceConversationId || '')

    // 核验轨迹文件：若先前 SessionStart 注入的 SYSTEM_MESSAGE 已实际落盘，则直接写 .done 并清理，绝不重复注入
    if (
      transcriptAlreadyContainsForkContext(
        conversationId,
        sourceConversationId,
        explicitTranscriptPath,
        allowDefaultAppScan,
      )
    ) {
      writeFileAtomicSync(donePath, `${new Date(now).toISOString()}\n`)
      cleanupPendingAcrossDirs(conversationId, candidateDirs)
      return null
    }

    const claim = readClaim(claimPath)
    if (event === 'SessionStart') {
      if (claim?.triedSessionStart) return null
      // 保留 pending 文件直到 PreInvocation 确认落盘或兜底，避免 SessionStart 被静默丢弃后永久丢失上下文
      writeFileAtomicSync(
        claimPath,
        `${JSON.stringify({ triedSessionStart: true, triedPreInvocation: false, at: now })}\n`,
      )
    } else {
      if (claim?.triedPreInvocation) return null
      // PreInvocation 经实测稳定落盘：完成注入即刻落 .done 并清理 pending，杜绝后续轮次重复注入破坏缓存
      writeFileAtomicSync(donePath, `${new Date(now).toISOString()}\n`)
      cleanupPendingAcrossDirs(conversationId, candidateDirs)
    }

    return {
      conversationId,
      sourceConversationId,
      sourceTitle: String(raw.sourceTitle || 'Untitled'),
      forkTurnIndex: typeof raw.forkTurnIndex === 'number' ? raw.forkTurnIndex : 1,
      systemMessage: raw.systemMessage,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    }
  } catch {
    return null
  } finally {
    releaseFileLock(lockPath)
  }
}

/**
 * 纯处理入口（支持测试注入 `dataDir` 与 `now`）。
 */
export function handleHookEvent(
  event: SupportedHookEvent | undefined,
  payload: HookInputPayload,
  options: { dataDir?: string; now?: number } = {},
): HookOutputPayload {
  if (!event) return {}
  const rawConvId = payload.conversationId ?? payload.conversation_id
  if (!isSafeConversationId(rawConvId)) return {}

  const conversationId = rawConvId.trim()
  const now = options.now ?? Date.now()
  const candidateDirs = options.dataDir
    ? [path.resolve(options.dataDir)]
    : resolveCandidateDataDirs()

  if (event === 'SessionStart') {
    for (const dir of candidateDirs) {
      pruneStaleMarkers(dir, now)
    }
  }

  const transcriptPath = payload.transcriptPath ?? payload.transcript_path
  const pending = tryConsumePendingHydration(
    event,
    conversationId,
    candidateDirs,
    now,
    transcriptPath,
    !options.dataDir,
  )
  if (!pending) return {}

  // 仅输出纯净 systemMessage（不含 metadata.user_markdown），与宿主运行态 100% 兼容且不被静默丢弃
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: pending.systemMessage,
        },
      },
    ],
  }
}

function runCli(): void {
  try {
    const stdinText = fs.readFileSync(0, 'utf8').trim()
    const payload = stdinText ? (JSON.parse(stdinText) as HookInputPayload) : {}
    const event = resolveHookEvent(process.argv[2], payload.hookEventName)
    const output = handleHookEvent(event, payload)
    process.stdout.write(`${JSON.stringify(output)}\n`)
  } catch {
    // Fail-open：绝不阻断代理主循环
    process.stdout.write('{}\n')
  }
}

if (typeof process !== 'undefined' && process.argv[1] && /[\\/]hook\.m?js$/i.test(process.argv[1])) {
  runCli()
}
