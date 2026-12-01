/**
 * Antigravity 生命周期 Hook 处理器（`SessionStart` / `PreInvocation`）。
 *
 * 职责：
 * 当守护进程通过官方 `ConversationService.CreateConversation` 创建了一条空的分叉子会话后，
 * 本处理器在该子会话首次启动或首次调用模型前，幂等消费 `pending-hydration/<conversationId>.json`
 * 并一次性注入继承上下文与「Forked from」提示横幅，绝不在后续轮次重复注入破坏缓存。
 */

import fs from 'node:fs'
import path from 'node:path'
import type { PendingHydration } from '../core/types.ts'
import { resolveCandidateDataDirs, writeFileAtomicSync } from '../daemon/platform.ts'

export interface HookInputPayload {
  readonly hookEventName?: string
  readonly conversationId?: string
  readonly conversation_id?: string
}

export interface InjectedSystemStep {
  readonly systemMessage: {
    readonly systemMessage: string
    readonly metadata?: {
      readonly user_markdown?: string
    }
  }
}

export interface HookOutputPayload {
  readonly injectSteps?: readonly InjectedSystemStep[]
}

export type SupportedHookEvent = 'SessionStart' | 'PreInvocation'

const STALE_MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export function resolveHookEvent(
  cliArg: string | undefined,
  payloadEvent: string | undefined,
): SupportedHookEvent | undefined {
  const raw = (payloadEvent ?? cliArg ?? '').trim().toLowerCase()
  if (raw === 'sessionstart' || raw === 'session-start') return 'SessionStart'
  if (raw === 'preinvocation' || raw === 'pre-invocation') return 'PreInvocation'
  return undefined
}

function isSafeConversationId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{4,128}$/.test(id.trim())
}

function pruneStaleMarkers(dataDir: string, now: number): void {
  for (const sub of ['pending-hydration', 'hydrated']) {
    const dir = path.join(dataDir, sub)
    try {
      if (!fs.existsSync(dir)) continue
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry)
        try {
          const stat = fs.statSync(full)
          if (stat.isFile() && now - stat.mtimeMs > STALE_MARKER_MAX_AGE_MS) {
            fs.rmSync(full, { force: true })
          }
        } catch {
          // ignore single entry errors
        }
      }
    } catch {
      // ignore directory errors
    }
  }
}

function tryConsumePendingHydration(
  conversationId: string,
  candidateDirs: readonly string[],
  now: number,
): PendingHydration | null {
  // 若任意候选目录已有 `.done` 标记，说明已完成过一次注入，清理残留文件并返回 null
  for (const dir of candidateDirs) {
    const donePath = path.join(dir, 'hydrated', `${conversationId}.done`)
    if (fs.existsSync(donePath)) {
      for (const d of candidateDirs) {
        try {
          fs.rmSync(path.join(d, 'pending-hydration', `${conversationId}.json`), { force: true })
        } catch {
          // ignore
        }
      }
      return null
    }
  }

  for (const dir of candidateDirs) {
    const pendingPath = path.join(dir, 'pending-hydration', `${conversationId}.json`)
    if (!fs.existsSync(pendingPath)) continue
    try {
      const raw = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as Partial<PendingHydration>
      if (typeof raw?.systemMessage !== 'string' || !raw.systemMessage.trim()) {
        fs.rmSync(pendingPath, { force: true })
        return null
      }

      // 先原子写入幂等标记并删除 pending 文件，保证即便中断也不会重复注入
      const donePath = path.join(dir, 'hydrated', `${conversationId}.done`)
      writeFileAtomicSync(donePath, `${new Date(now).toISOString()}\n`)
      for (const d of candidateDirs) {
        try {
          fs.rmSync(path.join(d, 'pending-hydration', `${conversationId}.json`), { force: true })
        } catch {
          // ignore
        }
      }

      return {
        conversationId,
        sourceConversationId: String(raw.sourceConversationId || ''),
        sourceTitle: String(raw.sourceTitle || 'Untitled'),
        forkTurnIndex: typeof raw.forkTurnIndex === 'number' ? raw.forkTurnIndex : 1,
        systemMessage: raw.systemMessage,
        userMarkdown: typeof raw.userMarkdown === 'string' ? raw.userMarkdown : '',
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
      }
    } catch {
      return null
    }
  }
  return null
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

  const pending = tryConsumePendingHydration(conversationId, candidateDirs, now)
  if (!pending) return {}

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: pending.systemMessage,
          ...(pending.userMarkdown ? { metadata: { user_markdown: pending.userMarkdown } } : {}),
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
