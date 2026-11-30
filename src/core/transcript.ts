import type { LogicalTurn, PendingHydration } from './types.ts'

interface RawTranscriptStep {
  readonly step_index?: unknown
  readonly type?: unknown
  readonly status?: unknown
  readonly created_at?: unknown
  readonly content?: unknown
  readonly tool_calls?: ReadonlyArray<{ readonly name?: unknown }>
}

const DEFAULT_MAX_HYDRATION_CHARS = 32_000
const MAX_SINGLE_TEXT_CHARS = 4_000

/**
 * 清理用户输入中的 Antigravity 系统附加标签，提取真正可读的用户文本。
 */
export function cleanUserContent(raw: string): string {
  if (!raw) return ''
  let text = raw
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)
  if (reqMatch) {
    text = reqMatch[1]
  }
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
  return text.trim()
}

function truncateText(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  return `${clean.slice(0, Math.max(0, limit - 16))}\n... [truncated]`
}

/**
 * 将 Antigravity `transcript.jsonl` 解析为按时间顺序排列的 1-based 逻辑对话轮次。
 * 忽略损坏行与无关中间心跳，绝不抛出解析异常。
 */
export function parseTranscriptTurns(jsonlText: string): LogicalTurn[] {
  if (!jsonlText || typeof jsonlText !== 'string') return []
  const lines = jsonlText.split(/\r?\n/)
  const turns: Array<{
    turnIndex: number
    userStepIndex: number
    assistantStepIndex: number
    userText: string
    assistantText: string
    toolNames: Set<string>
    createdAt?: string
  }> = []

  let active: (typeof turns)[number] | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let step: RawTranscriptStep
    try {
      step = JSON.parse(line) as RawTranscriptStep
    } catch {
      continue
    }

    const stepIndex = typeof step.step_index === 'number' ? step.step_index : -1
    const stepType = typeof step.type === 'string' ? step.type : ''
    const content = typeof step.content === 'string' ? step.content : ''

    if (stepType === 'USER_INPUT') {
      active = {
        turnIndex: turns.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : turns.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : turns.length,
        userText: cleanUserContent(content),
        assistantText: '',
        toolNames: new Set<string>(),
        createdAt: typeof step.created_at === 'string' ? step.created_at : undefined,
      }
      turns.push(active)
      continue
    }

    if (!active) continue

    if (stepType === 'PLANNER_RESPONSE') {
      if (stepIndex >= 0) {
        active.assistantStepIndex = stepIndex
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (typeof tc?.name === 'string' && tc.name.trim()) {
            active.toolNames.add(tc.name.trim())
          }
        }
      }
      if (content.trim()) {
        active.assistantText = content.trim()
      }
    }
  }

  return turns.map((t) => ({
    turnIndex: t.turnIndex,
    userStepIndex: t.userStepIndex,
    assistantStepIndex: t.assistantStepIndex,
    userText: t.userText,
    assistantText: t.assistantText,
    toolNames: [...t.toolNames],
    createdAt: t.createdAt,
  }))
}

/**
 * 截取从开头到指定轮次（含）的对话切片。
 */
export function sliceTurnsUpTo(
  turns: readonly LogicalTurn[],
  turnIndex?: number,
): LogicalTurn[] {
  if (turns.length === 0) return []
  if (typeof turnIndex !== 'number' || !Number.isFinite(turnIndex) || turnIndex <= 0) {
    return [...turns]
  }
  const clamped = Math.min(Math.floor(turnIndex), turns.length)
  return turns.slice(0, clamped)
}

function formatSingleTurnBlock(turn: LogicalTurn, perMsgLimit: number): string {
  const parts: string[] = [`### Turn ${turn.turnIndex}`]
  if (turn.userText) {
    parts.push(`**User:**\n${truncateText(turn.userText, perMsgLimit)}`)
  }
  if (turn.toolNames.length > 0) {
    parts.push(`_Tools used: ${turn.toolNames.slice(0, 12).join(', ')}_`)
  }
  if (turn.assistantText) {
    parts.push(`**Assistant:**\n${truncateText(turn.assistantText, perMsgLimit)}`)
  }
  return parts.join('\n\n')
}

export interface BuildHydrationOptions {
  readonly sourceConversationId: string
  readonly sourceTitle: string
  readonly turns: readonly LogicalTurn[]
  readonly forkTurnIndex?: number
  readonly maxChars?: number
  readonly now?: number
}

/**
 * 构建分叉新会话首次唤醒时一次性注入的上下文载荷。
 * 同时生成供模型消费的 `systemMessage` 和前端直接内联展示的 `userMarkdown`。
 */
export function buildForkHydrationPayload(
  targetConversationId: string,
  opts: BuildHydrationOptions,
): PendingHydration {
  const maxChars = Math.max(2000, opts.maxChars ?? DEFAULT_MAX_HYDRATION_CHARS)
  const sliced = sliceTurnsUpTo(opts.turns, opts.forkTurnIndex)
  const effectiveTurn =
    sliced.length > 0
      ? sliced[sliced.length - 1].turnIndex
      : Math.max(1, opts.forkTurnIndex ?? 1)
  const safeTitle = (opts.sourceTitle || 'Untitled').replace(/[\[\]\r\n]/g, ' ').trim() || 'Untitled'

  const header = [
    `This conversation was forked from "${safeTitle}" (conversationId: ${opts.sourceConversationId}) right after Turn #${effectiveTurn}.`,
    'Treat the inherited turns below as established prior conversation context, and continue seamlessly from the user’s next message without re-running completed earlier steps unless asked.',
  ].join(' ')

  let body = ''
  if (sliced.length === 0) {
    body = '(No earlier transcript turns were available on disk; treat this as a clean branch.)'
  } else {
    const blocks = sliced.map((t) => formatSingleTurnBlock(t, MAX_SINGLE_TEXT_CHARS))
    const joined = blocks.join('\n\n---\n\n')
    if (joined.length + header.length + 128 <= maxChars) {
      body = joined
    } else if (sliced.length > 2) {
      // 预算紧张时优先保住首轮与最末轮（用户分叉锚点所在轮次），再按剩余预算分配字数
      const bodyBudget = Math.max(800, maxChars - header.length - 120)
      const keepTurns = sliced.length >= 3 ? [sliced[0], sliced[sliced.length - 1]] : sliced
      const omitted = sliced.length - keepTurns.length
      const middleSummary = `\n\n---\n\n_[${omitted} earlier middle turn(s) abbreviated to fit fork context budget]_\n\n---\n\n`
      const msgLimit = Math.max(
        180,
        Math.floor((bodyBudget - middleSummary.length - 160) / (keepTurns.length * 2)),
      )
      const headBlock = formatSingleTurnBlock(keepTurns[0], msgLimit)
      const tailBlock = formatSingleTurnBlock(keepTurns[1], Math.min(2800, msgLimit * 2))
      body = `${headBlock}${middleSummary}${tailBlock}`
      if (body.length > bodyBudget) {
        const tightLimit = Math.max(120, Math.floor((bodyBudget - middleSummary.length - 160) / 4))
        body = `${formatSingleTurnBlock(keepTurns[0], tightLimit)}${middleSummary}${formatSingleTurnBlock(keepTurns[1], tightLimit)}`
      }
    } else {
      const bodyBudget = Math.max(800, maxChars - header.length - 64)
      const perMsg = Math.max(150, Math.floor((bodyBudget - 120) / Math.max(1, sliced.length * 2)))
      body = sliced.map((t) => formatSingleTurnBlock(t, perMsg)).join('\n\n---\n\n')
    }
  }

  const systemMessage = `${header}\n\n${body}`
  const userMarkdown = `> **⑂ Forked from** [${safeTitle}](conversation://${opts.sourceConversationId}) · Turn #${effectiveTurn}`

  return {
    conversationId: targetConversationId,
    sourceConversationId: opts.sourceConversationId,
    sourceTitle: safeTitle,
    forkTurnIndex: effectiveTurn,
    systemMessage,
    userMarkdown,
    createdAt: opts.now ?? Date.now(),
  }
}
