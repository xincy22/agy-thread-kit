import type {
  ConversationTurnMeta,
  ConversationTurnsMeta,
  InheritedHistoryTurn,
  LogicalTurn,
  PendingHydration,
} from './types.ts'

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
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>/i.exec(text)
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
 * 从子分支的 `transcript.jsonl` 中提取此前由 Thread Kit 注入的祖先分叉上下文（用于多级分叉透传）。
 */
export function extractInheritedForkContext(jsonlText: string): string | undefined {
  if (!jsonlText || typeof jsonlText !== 'string') return undefined
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let step: RawTranscriptStep
    try {
      step = JSON.parse(line) as RawTranscriptStep
    } catch {
      continue
    }
    const stepType = typeof step.type === 'string' ? step.type : ''
    const content = typeof step.content === 'string' ? step.content.trim() : ''
    if (!content) continue
    if (
      (stepType === 'SYSTEM_MESSAGE' || stepType === 'GENERIC' || stepType === '') &&
      content.includes('This conversation was forked from "')
    ) {
      const innerMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*)\s*<\/SYSTEM_MESSAGE>/i.exec(content)
      const clean = (innerMatch ? innerMatch[1] : content).trim()
      if (clean.startsWith('This conversation was forked from "')) {
        return clean
      }
    }
  }
  return undefined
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
    assistantParts: string[]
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
        assistantParts: [],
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
      const trimmed = content.trim()
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed)
      }
    }
  }

  return turns.map((t) => ({
    turnIndex: t.turnIndex,
    userStepIndex: t.userStepIndex,
    assistantStepIndex: t.assistantStepIndex,
    userText: t.userText,
    assistantText: t.assistantParts.join('\n\n'),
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
  readonly inheritedContext?: string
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

  const rawInherited = (opts.inheritedContext || '').trim()
  let ancestorSection = ''
  if (rawInherited) {
    const ancestorBudget =
      sliced.length === 0
        ? Math.max(600, maxChars - header.length - 96)
        : Math.max(400, Math.floor((maxChars - header.length - 160) * 0.42))
    ancestorSection = `## Inherited Ancestor Context\n\n${truncateText(rawInherited, ancestorBudget)}`
  }

  const remainingMaxChars = Math.max(
    1000,
    maxChars - (ancestorSection ? ancestorSection.length + 12 : 0),
  )

  let body = ''
  if (sliced.length === 0) {
    body = ancestorSection
      ? ''
      : '(No earlier transcript turns were available on disk; treat this as a clean branch.)'
  } else {
    const blocks = sliced.map((t) => formatSingleTurnBlock(t, MAX_SINGLE_TEXT_CHARS))
    const joined = blocks.join('\n\n---\n\n')
    if (joined.length + header.length + 128 <= remainingMaxChars) {
      body = joined
    } else if (sliced.length > 2) {
      // 预算紧张时优先保住首轮（原始目标）+ 从分叉锚点倒推尽量多近期完整轮次，充分利用预算
      const bodyBudget = Math.max(600, remainingMaxChars - header.length - 120)
      const headBudget = Math.min(2400, Math.max(260, Math.floor(bodyBudget * 0.2)))
      const headPerMsg = Math.max(120, Math.floor((headBudget - 80) / 2))
      const headBlock = formatSingleTurnBlock(sliced[0], headPerMsg)

      const tailTurns: LogicalTurn[] = []
      const tailBlocks: string[] = []
      const sepLen = '\n\n---\n\n'.length
      const middleReserve = 120
      let used = headBlock.length + middleReserve

      for (let idx = sliced.length - 1; idx >= 1; idx--) {
        const candidate = formatSingleTurnBlock(sliced[idx], MAX_SINGLE_TEXT_CHARS)
        const addLen = candidate.length + (tailBlocks.length > 0 ? sepLen : 0)
        if (tailBlocks.length === 0) {
          // 锚点轮次（分叉所在最末轮）必须完整或按剩余预算保底保留
          if (used + addLen <= bodyBudget) {
            tailBlocks.unshift(candidate)
            tailTurns.unshift(sliced[idx])
            used += addLen
          } else {
            const avail = Math.max(240, bodyBudget - used)
            const tailPerMsg = Math.max(120, Math.floor((avail - 80) / 2))
            const trimmedTail = formatSingleTurnBlock(sliced[idx], tailPerMsg)
            tailBlocks.unshift(trimmedTail)
            tailTurns.unshift(sliced[idx])
            used += trimmedTail.length
            break
          }
        } else if (used + addLen <= bodyBudget) {
          tailBlocks.unshift(candidate)
          tailTurns.unshift(sliced[idx])
          used += addLen
        } else {
          break
        }
      }

      const omitted = sliced.length - 1 - tailTurns.length
      if (omitted > 0) {
        const middleSummary = `\n\n---\n\n_[${omitted} earlier middle turn(s) abbreviated to fit fork context budget]_\n\n---\n\n`
        body = `${headBlock}${middleSummary}${tailBlocks.join('\n\n---\n\n')}`
        if (body.length > bodyBudget) {
          const tightLimit = Math.max(120, Math.floor((bodyBudget - middleSummary.length - 160) / 4))
          body = `${formatSingleTurnBlock(sliced[0], tightLimit)}${middleSummary}${formatSingleTurnBlock(sliced[sliced.length - 1], tightLimit)}`
        }
      } else {
        body = [headBlock, ...tailBlocks].join('\n\n---\n\n')
      }
    } else {
      const bodyBudget = Math.max(600, remainingMaxChars - header.length - 64)
      const perMsg = Math.max(140, Math.floor((bodyBudget - 120) / Math.max(1, sliced.length * 2)))
      body = sliced.map((t) => formatSingleTurnBlock(t, perMsg)).join('\n\n---\n\n')
    }
  }

  const sections = [header, ancestorSection, body].filter(Boolean)
  const systemMessage = sections.join('\n\n---\n\n')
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

/**
 * 兜底解析 `PendingHydration.systemMessage` 中的历史轮次块（当父会话 `transcript.jsonl` 已被清理时仍可回放可读历史）。
 */
export function parseHydrationSystemMessageTurns(
  systemMessage: string,
  sourceConversationId: string,
  sourceTitle: string,
): InheritedHistoryTurn[] {
  if (!systemMessage || typeof systemMessage !== 'string') return []
  const turns: InheritedHistoryTurn[] = []
  const turnHeaderRe = /^### Turn (\d+)\s*$/gm
  const matches: Array<{ turnIndex: number; bodyStart: number; headerStart: number }> = []
  let m: RegExpExecArray | null
  while ((m = turnHeaderRe.exec(systemMessage)) !== null) {
    matches.push({
      turnIndex: Math.max(1, Number(m[1]) || 1),
      headerStart: m.index,
      bodyStart: m.index + m[0].length,
    })
  }
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].bodyStart
    const end = i + 1 < matches.length ? matches[i + 1].headerStart : systemMessage.length
    let block = systemMessage.slice(start, end).trim()
    block = block.replace(/(?:\r?\n)+---(?:\r?\n[\s\S]*)?$/, '').trim()
    if (!block) continue

    let userText = ''
    let assistantText = ''
    let toolNames: string[] = []

    const assistantMarker = '\n**Assistant:**\n'
    const assistantStart =
      block.startsWith('**Assistant:**\n') ? 0 : block.indexOf(assistantMarker)
    let beforeAssistant = block
    if (assistantStart >= 0) {
      beforeAssistant = block.slice(0, assistantStart).trim()
      assistantText = block
        .slice(assistantStart + (assistantStart === 0 ? '**Assistant:**\n'.length : assistantMarker.length))
        .trim()
    }

    const toolsRe = /(?:^|\n)_Tools used:\s*([^\n]+)_/
    const toolsMatch = toolsRe.exec(beforeAssistant)
    if (toolsMatch) {
      toolNames = toolsMatch[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      beforeAssistant = beforeAssistant.replace(toolsRe, '').trim()
    }

    if (beforeAssistant.startsWith('**User:**\n')) {
      userText = beforeAssistant.slice('**User:**\n'.length).trim()
    } else if (beforeAssistant.startsWith('**User:**')) {
      userText = beforeAssistant.slice('**User:**'.length).trim()
    }

    if (userText || assistantText || toolNames.length > 0) {
      turns.push({
        sourceConversationId,
        sourceTitle,
        turnIndex: matches[i].turnIndex,
        userText,
        assistantText,
        toolNames,
      })
    }
  }
  return turns
}

/**
 * 将 Markdown 原文与渲染后的 DOM 文本归一为跨格式一致的匹配指纹（去链接 URL、标点与空白，仅留字母/数字/CJK）。
 */
export function normalizeMatchKey(raw: string): string {
  if (!raw || typeof raw !== 'string') return ''
  const unwrappedLinks = raw.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
  return unwrappedLinks.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()
}

export function extractHeadTailKey(
  raw: string,
  sliceLen = 72,
): { readonly fullKey: string; readonly head: string; readonly tail: string } {
  const fullKey = normalizeMatchKey(raw)
  return {
    fullKey,
    head: fullKey.slice(0, sliceLen),
    tail: fullKey.length > sliceLen ? fullKey.slice(-sliceLen) : fullKey,
  }
}

/**
 * 从 `transcript.jsonl` 提取全量轮次的轻量指纹元数据，供前端精准映射被虚拟化/懒加载的 DOM 回复轮次。
 */
export function parseTranscriptTurnsMeta(
  conversationId: string,
  jsonlText: string,
): ConversationTurnsMeta {
  if (!jsonlText || typeof jsonlText !== 'string') {
    return { conversationId, totalTurns: 0, turns: [] }
  }
  const acc: Array<{
    turnIndex: number
    userStepIndex: number
    assistantStepIndex: number
    userText: string
    assistantParts: string[]
  }> = []

  let active: (typeof acc)[number] | null = null
  for (const rawLine of jsonlText.split(/\r?\n/)) {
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
        turnIndex: acc.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        userText: cleanUserContent(content),
        assistantParts: [],
      }
      acc.push(active)
      continue
    }
    if (!active) continue
    if (stepType === 'PLANNER_RESPONSE') {
      if (stepIndex >= 0) active.assistantStepIndex = stepIndex
      const trimmed = content.trim()
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed)
      }
    }
  }

  const turns: ConversationTurnMeta[] = acc.map((t) => {
    const joined = t.assistantParts.join('\n\n')
    const fullHT = extractHeadTailKey(joined)
    const userHT = extractHeadTailKey(t.userText)
    const stepHeads: string[] = []
    const stepTails: string[] = []
    for (const part of t.assistantParts) {
      const ht = extractHeadTailKey(part)
      if (ht.head && !stepHeads.includes(ht.head)) stepHeads.push(ht.head)
      if (ht.tail && !stepTails.includes(ht.tail)) stepTails.push(ht.tail)
    }
    return {
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userKey: userHT.head,
      assistantHead: fullHT.head,
      assistantTail: fullHT.tail,
      stepHeads,
      stepTails,
    }
  })

  return {
    conversationId,
    totalTurns: turns.length,
    turns,
  }
}

export interface MountedResponseProbe {
  readonly headKey: string
  readonly tailKey: string
  readonly userKey?: string
}

function keyOverlapScore(probeKey: string, refKey: string, weight: number, minPartial = 10): number {
  if (!probeKey || !refKey) return 0
  if (probeKey === refKey) return weight
  const shorter = probeKey.length <= refKey.length ? probeKey : refKey
  const longer = probeKey.length <= refKey.length ? refKey : probeKey
  if (shorter.length >= minPartial && longer.includes(shorter)) {
    return Math.round(weight * 0.92)
  }
  if (probeKey.length >= 20 && refKey.length >= 20) {
    const pTail = probeKey.slice(-20)
    const pHead = probeKey.slice(0, 20)
    if (refKey.includes(pTail) || refKey.includes(pHead)) {
      return Math.round(weight * 0.84)
    }
  }
  return 0
}

function scoreProbeAgainstTurn(probe: MountedResponseProbe, turn: ConversationTurnMeta): number {
  let tailBest = keyOverlapScore(probe.tailKey, turn.assistantTail, 100)
  for (const st of turn.stepTails) {
    const s = keyOverlapScore(probe.tailKey, st, 98)
    if (s > tailBest) tailBest = s
  }

  let headBest = keyOverlapScore(probe.headKey, turn.assistantHead, 80)
  for (const sh of turn.stepHeads) {
    const s = keyOverlapScore(probe.headKey, sh, 78)
    if (s > headBest) headBest = s
  }

  const userScore =
    probe.userKey && turn.userKey
      ? keyOverlapScore(probe.userKey, turn.userKey, 65, 4)
      : 0

  return tailBest + headBest + userScore
}

/**
 * 将当前视口已挂载的 DOM 回复（可能是长对话末尾懒加载切片）单调对齐到 `transcript.jsonl` 的真实 1-based 轮次号。
 */
export function matchMountedResponsesToTurns(
  mounted: readonly MountedResponseProbe[],
  meta: ConversationTurnsMeta,
): number[] {
  const m = mounted.length
  if (m === 0) return []
  const n = meta.turns.length
  if (n === 0) {
    return mounted.map((_, idx) => idx + 1)
  }

  // 1. 计算每个已挂载回复与全量轮次的匹配得分，仅挑选高置信度命中参与单调对齐
  const scores: number[][] = mounted.map((probe) =>
    meta.turns.map((turn) => scoreProbeAgainstTurn(probe, turn)),
  )
  const matchedPos: number[] = []
  for (let i = 0; i < m; i++) {
    let best = 0
    for (let j = 0; j < n; j++) {
      if (scores[i][j] > best) best = scores[i][j]
    }
    if (best >= 50) matchedPos.push(i)
  }

  // 若无任何正文命中，按长对话视口默认挂载末尾窗口的规律做尾部对齐（避免把第 38 轮错算成第 2 轮）
  if (matchedPos.length === 0) {
    const base = Math.max(0, n - m)
    return mounted.map((_, idx) => base + idx + 1)
  }

  // 2. 在命中集合上执行非递减单调 DP（支持同一轮含多个 AI 回复块，同时偏好贴合末尾相对位置）
  const k = matchedPos.length
  const dp: number[][] = Array.from({ length: k }, () => new Array<number>(n).fill(-Infinity))
  const parent: number[][] = Array.from({ length: k }, () => new Array<number>(n).fill(-1))

  for (let idx = 0; idx < k; idx++) {
    const domIdx = matchedPos[idx]
    const expectedJ = Math.max(0, Math.min(n - 1, n - m + domIdx))
    for (let j = 0; j < n; j++) {
      const tieBias = -0.001 * Math.abs(j - expectedJ)
      const local = scores[domIdx][j] + tieBias
      if (idx === 0) {
        dp[0][j] = local
      } else {
        let bestPrevVal = -Infinity
        let bestPrevJ = 0
        for (let pj = 0; pj <= j; pj++) {
          const stepBonus = pj < j ? 0.02 : 0
          const val = dp[idx - 1][pj] + stepBonus
          if (val > bestPrevVal) {
            bestPrevVal = val
            bestPrevJ = pj
          }
        }
        dp[idx][j] = bestPrevVal + local
        parent[idx][j] = bestPrevJ
      }
    }
  }

  let endJ = 0
  for (let j = 1; j < n; j++) {
    if (dp[k - 1][j] > dp[k - 1][endJ]) endJ = j
  }

  const resolved: Array<number | null> = new Array(m).fill(null)
  let curJ = endJ
  for (let idx = k - 1; idx >= 0; idx--) {
    resolved[matchedPos[idx]] = meta.turns[curJ].turnIndex
    curJ = parent[idx][curJ]
  }

  // 3. 对未命中回复按相邻锚点插值/外推（例如刚流式完成、尚未刷盘的最后一轮）
  for (let i = 0; i < m; i++) {
    if (resolved[i] !== null) continue
    let prev = -1
    for (let p = i - 1; p >= 0; p--) {
      if (resolved[p] !== null) {
        prev = p
        break
      }
    }
    let next = -1
    for (let q = i + 1; q < m; q++) {
      if (resolved[q] !== null) {
        next = q
        break
      }
    }
    if (prev >= 0 && next >= 0) {
      const low = resolved[prev]!
      const high = resolved[next]!
      resolved[i] = Math.min(high, Math.max(low, low + (i - prev)))
    } else if (prev >= 0) {
      resolved[i] = resolved[prev]! + (i - prev)
    } else if (next >= 0) {
      resolved[i] = Math.max(1, resolved[next]! - (next - i))
    } else {
      resolved[i] = Math.max(1, n - m + i + 1)
    }
  }

  return resolved.map((v, idx) => v ?? idx + 1)
}

/**
 * 守护进程侧二次兜底校验：当调用方提供回复正文/用户消息指纹时，即便前端尚未拉取完元数据也能定位到真实轮次。
 */
export function resolveTurnIndexFromHints(
  meta: ConversationTurnsMeta,
  turnIndexHint: number | undefined,
  responseHeadHint?: string,
  responseTailHint?: string,
  userHint?: string,
): number | undefined {
  if (meta.turns.length === 0) return turnIndexHint
  const probe: MountedResponseProbe = {
    headKey: normalizeMatchKey(responseHeadHint || '').slice(0, 72),
    tailKey: normalizeMatchKey(responseTailHint || '').slice(-72),
    userKey: normalizeMatchKey(userHint || '').slice(0, 72),
  }
  if (!probe.headKey && !probe.tailKey && !probe.userKey) {
    return turnIndexHint
  }

  let bestTurn: number | undefined
  let bestScore = 0
  for (const turn of meta.turns) {
    const score = scoreProbeAgainstTurn(probe, turn)
    // 同分时优先更靠后的轮次（与末尾优先习惯一致）
    if (score > bestScore || (score === bestScore && score >= 80 && bestTurn !== undefined && turn.turnIndex > bestTurn)) {
      bestScore = score
      bestTurn = turn.turnIndex
    }
  }
  return bestScore >= 80 && bestTurn !== undefined ? bestTurn : turnIndexHint
}
