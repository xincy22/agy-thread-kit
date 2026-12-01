import type {
  ConversationTurnMeta,
  ConversationTurnsMeta,
  LogicalTurn,
  PendingHydration,
  TranscriptCheckpoint,
} from './types.ts'

interface RawTranscriptStep {
  readonly step_index?: unknown
  readonly type?: unknown
  readonly status?: unknown
  readonly created_at?: unknown
  readonly content?: unknown
  readonly model?: unknown
  readonly truncated_fields?: unknown
  readonly tool_calls?: ReadonlyArray<{ readonly name?: unknown }>
}

interface TranscriptModelStep {
  readonly stepIndex: number
  readonly model: string
}

export interface ParsedTranscriptData {
  readonly turns: readonly LogicalTurn[]
  readonly meta: ConversationTurnsMeta
  readonly checkpoints: readonly TranscriptCheckpoint[]
  readonly modelSteps?: readonly TranscriptModelStep[]
  readonly lastModel?: string
}

export const FORK_CONTEXT_MARKER = 'This conversation was forked from '
export const FORK_CONTEXT_END_MARKER = '<!-- thread-kit:fork-end -->'
export const HOST_TRUNCATION_MARKER = '<truncated '
// Leave room for the host's SYSTEM_MESSAGE wrapper under its 49,152-byte cap.
export const DEFAULT_MAX_HYDRATION_BYTES = 44_000

const HOST_TRUNCATION_TAIL_RE =
  /<truncated \d+ bytes>(?:\s*(?:\r?\n)+\s*NOTE: The output was truncated[^\r\n]*)?\s*$/i

/**
 * 精准识别宿主截断的 `SYSTEM_MESSAGE` 记录（区分真正的尾部/紧凑日志截断与对话正文里引用的字面 `<truncated ` 文本）。
 */
export function isHostTruncatedContent(content: string, truncatedFields?: unknown): boolean {
  if (Array.isArray(truncatedFields) && truncatedFields.includes('content')) {
    return true
  }
  const trimmed = content.trim().replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, '').trimEnd()
  return HOST_TRUNCATION_TAIL_RE.test(trimmed)
}

const utf8Encoder = typeof TextEncoder === 'undefined' ? undefined : new TextEncoder()
const SECTION_SEPARATOR = '\n\n---\n\n'
const TEXT_TRUNCATION_NOTE = '\n... [truncated]'
const MIDDLE_OMISSION_NOTE = '\n\n_[Middle content abbreviated to fit fork context budget]_\n\n'

function codePointByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  return codePoint <= 0xffff ? 3 : 4
}

export function utf8ByteLength(text: string): number {
  if (utf8Encoder) return utf8Encoder.encode(text).length
  let bytes = 0
  for (const character of text) bytes += codePointByteLength(character.codePointAt(0)!)
  return bytes
}

export function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ''): string {
  const limit = Math.max(0, Math.floor(maxBytes) || 0)
  if (utf8ByteLength(text) <= limit) return text
  const suffixBytes = utf8ByteLength(suffix)
  const ending = suffixBytes <= limit ? suffix : ''
  const prefixBudget = limit - (ending ? suffixBytes : 0)
  let bytes = 0
  let end = 0
  for (const character of text) {
    bytes += codePointByteLength(character.codePointAt(0)!)
    if (bytes > prefixBudget) break
    end += character.length
  }
  return text.slice(0, end) + ending
}

/** Keep the opening and conclusion when the middle needs to be shortened. */
export function abbreviateUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text
  const available = maxBytes - utf8ByteLength(MIDDLE_OMISSION_NOTE)
  if (available < 8) return truncateUtf8Bytes(text, maxBytes)
  const headBudget = Math.floor(available / 2)
  const tailBudget = available - headBudget
  let start = text.length
  let tailBytes = 0
  while (start > 0) {
    const lastUnit = text.charCodeAt(start - 1)
    const pairStart = lastUnit >= 0xdc00 && lastUnit <= 0xdfff && start >= 2
      ? text.codePointAt(start - 2)!
      : 0
    const isPair = pairStart > 0xffff
    tailBytes += codePointByteLength(isPair ? pairStart : lastUnit)
    if (tailBytes > tailBudget) break
    start -= isPair ? 2 : 1
  }
  return truncateUtf8Bytes(text, headBudget) + MIDDLE_OMISSION_NOTE + text.slice(start)
}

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
  if (!raw || typeof raw !== 'string') {
    return { fullKey: '', head: '', tail: '' }
  }
  // 仅对首尾窗口做归一化正则，避免流式输出期反复对几十 KB 全文跑全局 Unicode 正则
  const windowLen = Math.max(512, sliceLen * 8)
  if (raw.length > windowLen * 2 + 64) {
    const head = normalizeMatchKey(raw.slice(0, windowLen)).slice(0, sliceLen)
    const tail = normalizeMatchKey(raw.slice(-windowLen)).slice(-sliceLen)
    return { fullKey: `${head}${tail}`, head, tail }
  }
  const fullKey = normalizeMatchKey(raw)
  return {
    fullKey,
    head: fullKey.slice(0, sliceLen),
    tail: fullKey.length > sliceLen ? fullKey.slice(-sliceLen) : fullKey,
  }
}

/**
 * 从子分支的 `transcript.jsonl` / `transcript_full.jsonl` 中提取此前由 Thread Kit 注入的祖先分叉上下文（用于多级分叉透传）。
 * 严格限定仅匹配 `SYSTEM_MESSAGE` 步骤（绝不误匹配 `GENERIC` 工具输出），并兼容宿主 `<SYSTEM_MESSAGE>` 与 hook 包装前缀。
 */
export function extractInheritedForkContext(jsonlText: string): string | undefined {
  if (!jsonlText || typeof jsonlText !== 'string') return undefined
  let legacyMatch: string | undefined
  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let step: RawTranscriptStep
    try {
      step = JSON.parse(line) as RawTranscriptStep
    } catch {
      continue
    }
    const stepType = step?.type
    const content = typeof step?.content === 'string' ? step.content.trim() : ''
    if (!content) continue
    if (
      stepType === 'SYSTEM_MESSAGE' &&
      content.includes(FORK_CONTEXT_MARKER) &&
      !isHostTruncatedContent(content, step?.truncated_fields)
    ) {
      const innerMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*)\s*<\/SYSTEM_MESSAGE>/i.exec(content)
      let clean = (innerMatch ? innerMatch[1] : content).trim()
      clean = clean
        .replace(/^The following system message was injected by a [A-Za-z0-9_-]+ hook:\s*/i, '')
        .trim()
      const markerIdx = clean.indexOf(FORK_CONTEXT_MARKER)
      if (markerIdx >= 0) {
        const extracted = clean.slice(markerIdx).trim()
        // 优先返回带完整结束哨兵的交付记录（避免 PreInvocation 兜底前残缺的 SessionStart 抢占）
        if (extracted.endsWith(FORK_CONTEXT_END_MARKER)) {
          return stripForkContextEndMarker(extracted)
        }
        if (legacyMatch === undefined) {
          legacyMatch = stripForkContextEndMarker(extracted)
        }
      }
    }
  }
  return legacyMatch
}

function stripForkContextEndMarker(text: string): string {
  const clean = text.trim()
  return clean.endsWith(FORK_CONTEXT_END_MARKER)
    ? clean.slice(0, -FORK_CONTEXT_END_MARKER.length).trimEnd()
    : clean
}

/**
 * 单遍解析 Antigravity `transcript_full.jsonl` / `transcript.jsonl`，一次产出：
 * - 按时间顺序排列的 1-based 逻辑对话轮次；
 * - 供前端懒加载视口精准对齐真实轮次的轻量指纹元数据；
 * - 用于按步骤还原分叉上下文的 `CHECKPOINT`、回复片段和模型记录。
 */
export function parseTranscriptBundle(
  conversationId: string,
  jsonlText: string,
): ParsedTranscriptData {
  if (!jsonlText || typeof jsonlText !== 'string') {
    return {
      turns: [],
      meta: { conversationId, totalTurns: 0, turns: [] },
      checkpoints: [],
    }
  }

  const acc: Array<{
    turnIndex: number
    userStepIndex: number
    assistantStepIndex: number
    userText: string
    assistantParts: string[]
    assistantSteps: NonNullable<LogicalTurn['assistantSteps']>[number][]
    model?: string
    toolNames: Set<string>
    createdAt?: string
  }> = []

  let active: (typeof acc)[number] | null = null
  let lastModel: string | undefined
  const checkpoints: TranscriptCheckpoint[] = []
  const modelSteps: TranscriptModelStep[] = []

  for (const rawLine of jsonlText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let step: RawTranscriptStep
    try {
      step = JSON.parse(line) as RawTranscriptStep
    } catch {
      continue
    }

    const stepIndex = typeof step?.step_index === 'number' ? step.step_index : -1
    const stepType = step?.type
    const content = typeof step?.content === 'string' ? step.content : ''
    const createdAt = typeof step?.created_at === 'string' ? step.created_at : undefined

    if (stepType === 'CHECKPOINT' && stepIndex >= 0) {
      const summary = content.trim()
      if (summary) checkpoints.push({ stepIndex, content: summary, ...(createdAt !== undefined ? { createdAt } : {}) })
    }

    if (stepType === 'USER_INPUT') {
      active = {
        turnIndex: acc.length + 1,
        userStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        assistantStepIndex: stepIndex >= 0 ? stepIndex : acc.length,
        userText: cleanUserContent(content),
        assistantParts: [],
        assistantSteps: [],
        toolNames: new Set<string>(),
        createdAt,
      }
      acc.push(active)
      continue
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const model = typeof step.model === 'string' ? step.model.trim() : ''
      if (model) {
        lastModel = model
        if (stepIndex >= 0) modelSteps.push({ stepIndex, model })
      }
      if (!active) continue
      const trimmed = content.trim()
      if (model) active.model = model
      const stepTools: string[] = []
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (typeof tc?.name === 'string' && tc.name.trim()) {
            const name = tc.name.trim()
            active.toolNames.add(name)
            if (!stepTools.includes(name)) stepTools.push(name)
          }
        }
      }
      if (stepIndex >= 0) {
        active.assistantStepIndex = stepIndex
        active.assistantSteps.push({
          stepIndex,
          text: trimmed,
          ...(model ? { model } : {}),
          ...(stepTools.length > 0 ? { toolNames: stepTools } : {}),
        })
      }
      if (trimmed && active.assistantParts[active.assistantParts.length - 1] !== trimmed) {
        active.assistantParts.push(trimmed)
      }
    }
  }

  const turns: LogicalTurn[] = []
  const metaTurns: ConversationTurnMeta[] = []

  for (const t of acc) {
    const assistantText = t.assistantParts.join('\n\n')
    turns.push({
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userText: t.userText,
      assistantText,
      ...(t.assistantSteps.length > 0 ? { assistantSteps: t.assistantSteps } : {}),
      ...(t.model ? { model: t.model } : {}),
      toolNames: [...t.toolNames],
      createdAt: t.createdAt,
    })

    const fullHT = extractHeadTailKey(assistantText)
    const userHT = extractHeadTailKey(t.userText)
    const stepHeads: string[] = []
    const stepTails: string[] = []
    for (const part of t.assistantParts) {
      const ht = extractHeadTailKey(part)
      if (ht.head && !stepHeads.includes(ht.head)) stepHeads.push(ht.head)
      if (ht.tail && !stepTails.includes(ht.tail)) stepTails.push(ht.tail)
    }
    metaTurns.push({
      turnIndex: t.turnIndex,
      userStepIndex: t.userStepIndex,
      assistantStepIndex: t.assistantStepIndex,
      userKey: userHT.head,
      assistantHead: fullHT.head,
      assistantTail: fullHT.tail,
      stepHeads,
      stepTails,
    })
  }

  return {
    turns,
    checkpoints,
    meta: {
      conversationId,
      totalTurns: metaTurns.length,
      turns: metaTurns,
    },
    ...(modelSteps.length > 0 ? { modelSteps } : {}),
    ...(lastModel ? { lastModel } : {}),
  }
}

export function resolveModelUpToStep(
  bundle: ParsedTranscriptData,
  maxStepIndex?: number,
): string | undefined {
  if (maxStepIndex === undefined) return bundle.lastModel
  let latest: TranscriptModelStep | undefined
  for (const step of bundle.modelSteps ?? []) {
    if (step.stepIndex <= maxStepIndex && (!latest || step.stepIndex >= latest.stepIndex)) {
      latest = step
    }
  }
  return latest?.model
}

export function parseTranscriptTurns(jsonlText: string): LogicalTurn[] {
  return [...parseTranscriptBundle('', jsonlText).turns]
}

export function parseTranscriptTurnsMeta(
  conversationId: string,
  jsonlText: string,
): ConversationTurnsMeta {
  return parseTranscriptBundle(conversationId, jsonlText).meta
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

function formatTurnBlock(turn: LogicalTurn, continued: boolean, maxBytes = Infinity): string {
  const heading = `### Turn ${turn.turnIndex}${continued ? ' (continued after compaction)' : ''}`
  const userLabel = turn.userText ? '\n\n**User:**\n' : ''
  const assistantLabel = turn.assistantText ? '\n\n**Assistant:**\n' : ''
  const tools = turn.toolNames.length > 0 ? `\n\n_Tools used: ${turn.toolNames.slice(0, 12).join(', ')}_` : ''
  const full = heading + userLabel + turn.userText + tools + assistantLabel + turn.assistantText
  if (maxBytes === Infinity || utf8ByteLength(full) <= maxBytes) return full

  const contentBudget = maxBytes - utf8ByteLength(heading + userLabel + assistantLabel)
  if (contentBudget <= 0) return truncateUtf8Bytes(heading, maxBytes)
  // 给回复保留充足份额，同时把回复未用完的预算全额返还给长用户提问，避免短回复白白砍断长提问
  const maxAssistantShare = Math.max(contentBudget - 2400, Math.floor(contentBudget * 0.75))
  const reservedAssistant = assistantLabel ? Math.min(utf8ByteLength(turn.assistantText), maxAssistantShare) : 0
  const userBudget = assistantLabel
    ? Math.max(Math.min(2400, Math.floor(contentBudget / 4)), contentBudget - reservedAssistant)
    : contentBudget
  const user = truncateUtf8Bytes(turn.userText, userBudget, TEXT_TRUNCATION_NOTE)
  const assistant = abbreviateUtf8Bytes(turn.assistantText, contentBudget - utf8ByteLength(user))
  const used = utf8ByteLength(user) + utf8ByteLength(assistant)
  const fittedTools = used + utf8ByteLength(tools) <= contentBudget ? tools : ''
  return heading + userLabel + user + fittedTools + assistantLabel + assistant
}

function turnsWithinContext(
  turns: readonly LogicalTurn[],
  cutoffStepIndex: number | undefined,
  checkpoint: TranscriptCheckpoint | undefined,
): { turn: LogicalTurn; continued: boolean }[] {
  const result: { turn: LogicalTurn; continued: boolean }[] = []
  for (const turn of turns) {
    const continued = checkpoint !== undefined && turn.userStepIndex <= checkpoint.stepIndex
    if (continued && turn.assistantStepIndex <= checkpoint.stepIndex) continue
    const cutWithinTurn = cutoffStepIndex !== undefined && turn.assistantStepIndex > cutoffStepIndex
    if (!continued && !cutWithinTurn) {
      result.push({ turn, continued })
      continue
    }

    const parts: string[] = []
    const inRangeTools = new Set<string>()
    for (const step of turn.assistantSteps ?? []) {
      if (continued && step.stepIndex <= checkpoint.stepIndex) continue
      if (cutoffStepIndex !== undefined && step.stepIndex > cutoffStepIndex) continue
      if (step.text && parts[parts.length - 1] !== step.text) parts.push(step.text)
      for (const name of step.toolNames ?? []) inRangeTools.add(name)
    }
    if (continued && parts.length === 0 && inRangeTools.size === 0) continue
    result.push({
      turn: {
        ...turn,
        userText: continued ? '' : turn.userText,
        assistantText: parts.join('\n\n'),
        toolNames: [...inRangeTools],
      },
      continued,
    })
  }
  return result
}

export interface BuildHydrationOptions {
  readonly sourceConversationId: string
  readonly sourceTitle: string
  readonly turns: readonly LogicalTurn[]
  readonly forkTurnIndex?: number
  readonly forkStepIndex?: number
  readonly checkpoints?: readonly TranscriptCheckpoint[]
  readonly sourceTranscriptPath?: string
  readonly inheritedContext?: string
  readonly maxBytes?: number
  /** Legacy alias for the byte budget when maxBytes is omitted. */
  readonly maxChars?: number
  readonly now?: number
}

function sectionCost(section: string): number {
  return section ? SECTION_SEPARATOR.length + utf8ByteLength(section) : 0
}

function formatContextSection(
  heading: string,
  content: string,
  maxBytes: number,
  keepTail = false,
): string {
  const prefix = heading + '\n\n'
  const contentBudget = maxBytes - SECTION_SEPARATOR.length - utf8ByteLength(prefix)
  if (contentBudget <= 0) return ''
  const fitted = keepTail
    ? abbreviateUtf8Bytes(content, contentBudget)
    : truncateUtf8Bytes(content, contentBudget, TEXT_TRUNCATION_NOTE)
  return fitted ? prefix + fitted : ''
}

function buildHydrationBody(
  turns: ReturnType<typeof turnsWithinContext>,
  checkpoint: TranscriptCheckpoint | undefined,
  inherited: string,
  budget: number,
): string[] {
  const baselineHeading = checkpoint
    ? `## Compacted Prior Context (up to step ${checkpoint.stepIndex})`
    : '## Inherited Ancestor Context'
  const baselineContent = checkpoint ? checkpoint.content : inherited
  const baseline = baselineContent ? baselineHeading + '\n\n' + baselineContent : ''
  const blocks = turns.map(({ turn, continued }) => formatTurnBlock(turn, continued))
  const allSections = [baseline, ...blocks].filter(Boolean)
  if (allSections.length === 0) {
    allSections.push('(No earlier transcript turns were available on disk; treat this as a clean branch.)')
  }
  if (allSections.reduce((used, section) => used + sectionCost(section), 0) <= budget) return allSections

  const last = turns.at(-1)
  if (!last) {
    return [formatContextSection(baselineHeading, baselineContent, budget, !checkpoint)].filter(Boolean)
  }

  const earlierBlocks = blocks.slice(0, -1)
  const hasEarlierContext = Boolean(baseline || earlierBlocks.length)
  // Reserve a small part of the budget for history if the anchor itself is very long.
  const historyReserve = hasEarlierContext ? Math.min(4000, Math.floor(budget / 4)) : 0
  const anchorBudget = budget - historyReserve
  const anchor = formatTurnBlock(last.turn, last.continued, anchorBudget - SECTION_SEPARATOR.length)
  let remaining = budget - sectionCost(anchor)
  const omission = '_[Earlier turns abbreviated to fit fork context budget]_'
  const omissionReserve = earlierBlocks.length && sectionCost(omission) <= remaining
    ? sectionCost(omission)
    : 0
  remaining -= omissionReserve

  let ancestorSection = ''
  if (!checkpoint && baseline) {
    const share = earlierBlocks.length ? Math.floor(remaining / 2) : remaining
    ancestorSection = formatContextSection(baselineHeading, inherited, share, true)
    remaining -= sectionCost(ancestorSection)
  }

  let firstBlock = ''
  if (!checkpoint && earlierBlocks.length && remaining >= 128) {
    const allEarlierFit = earlierBlocks.reduce((used, block) => used + sectionCost(block), 0) <= remaining
    const firstBudget = allEarlierFit ? remaining : Math.min(2400, Math.floor(remaining / 2))
    firstBlock = formatTurnBlock(turns[0].turn, false, firstBudget - SECTION_SEPARATOR.length)
    remaining -= sectionCost(firstBlock)
  }

  const checkpointReserve = checkpoint
    ? Math.min(sectionCost(baseline), Math.ceil(remaining / 2))
    : 0
  const recentBlocks: string[] = []
  const firstRecentIndex = firstBlock ? 1 : 0
  for (let index = earlierBlocks.length - 1; index >= firstRecentIndex; index--) {
    const avail = remaining - checkpointReserve
    if (avail < 128) break
    const block = earlierBlocks[index]
    const cost = sectionCost(block)
    if (cost <= avail) {
      recentBlocks.push(block)
      remaining -= cost
      continue
    }
    // 遇到超大次新轮次时按可用空间精简装入（多于一轮时保留部分余量给更早的短轮次），剩余不足 2400B 时停止避免塞入碎片段
    if (avail < 2400) break
    const slot =
      index > firstRecentIndex
        ? Math.min(avail, Math.max(2400, Math.floor(avail * 0.7)))
        : avail
    const fitted = formatTurnBlock(turns[index].turn, turns[index].continued, slot - SECTION_SEPARATOR.length)
    const fittedCost = sectionCost(fitted)
    if (fitted && fittedCost <= avail) {
      recentBlocks.push(fitted)
      remaining -= fittedCost
    } else {
      break
    }
  }

  const omitted = earlierBlocks.length - firstRecentIndex - recentBlocks.length
  const omissionSection = omitted > 0 && omissionReserve ? omission : ''
  if (checkpoint) {
    if (!omissionSection) remaining += omissionReserve
    ancestorSection = formatContextSection(baselineHeading, checkpoint.content, remaining)
  }
  return [ancestorSection, firstBlock, omissionSection, ...recentBlocks.reverse(), anchor].filter(Boolean)
}

/** Build the context injected when the fork session first runs. */
export function buildForkHydrationPayload(
  targetConversationId: string,
  opts: BuildHydrationOptions,
): PendingHydration {
  const requestedBytes = opts.maxBytes ?? opts.maxChars ?? DEFAULT_MAX_HYDRATION_BYTES
  const maxBytes = Math.max(0, Math.floor(requestedBytes) || 0)
  const sliced = sliceTurnsUpTo(opts.turns, opts.forkTurnIndex)
  const cutoffStepIndex = opts.forkStepIndex ?? sliced.at(-1)?.assistantStepIndex
  const selected = cutoffStepIndex === undefined
    ? sliced
    : sliced.filter((turn) => turn.userStepIndex <= cutoffStepIndex)
  const effectiveTurn = selected.at(-1)?.turnIndex ?? Math.max(1, opts.forkTurnIndex ?? 1)
  const safeTitle = (opts.sourceTitle || 'Untitled').replace(/[\[\]\r\n]/g, ' ').trim() || 'Untitled'

  const header = [
    `${FORK_CONTEXT_MARKER}conversation ${opts.sourceConversationId} right after Turn #${effectiveTurn} (title: "${safeTitle}").`,
    'Treat the inherited turns below as established prior conversation context, and continue seamlessly from the user’s next message without re-running completed earlier steps unless asked.',
  ].join(' ')
  const boundaryNote = cutoffStepIndex === undefined
    ? 'Only read raw historical tool records if you can verify they precede the fork boundary.'
    : `If you need raw historical tool outputs, only read records with step_index <= ${cutoffStepIndex}. Never read later turns.`
  const provenance = opts.sourceTranscriptPath
    ? `\n\nParent transcript: ${opts.sourceTranscriptPath}. ${boundaryNote}`
    : ''

  let checkpoint: TranscriptCheckpoint | undefined
  for (const candidate of opts.checkpoints ?? []) {
    if (
      cutoffStepIndex !== undefined &&
      candidate.stepIndex <= cutoffStepIndex &&
      (!checkpoint || candidate.stepIndex >= checkpoint.stepIndex)
    ) {
      checkpoint = candidate
    }
  }

  const markerBytes = utf8ByteLength(FORK_CONTEXT_END_MARKER)
  const footer = '\n\n' + FORK_CONTEXT_END_MARKER
  const sectionBudget = Math.max(0, maxBytes - utf8ByteLength(footer))
  const headerBudget = Math.min(sectionBudget, Math.max(1024, Math.floor(sectionBudget / 4)))
  const fittedHeader = truncateUtf8Bytes(header + provenance, headerBudget)
  const body = fittedHeader
    ? buildHydrationBody(
      turnsWithinContext(selected, cutoffStepIndex, checkpoint),
      checkpoint,
      stripForkContextEndMarker(opts.inheritedContext ?? ''),
      sectionBudget - utf8ByteLength(fittedHeader),
    )
    : []
  // Budgets smaller than the marker itself cannot carry a valid context.
  const systemMessage = fittedHeader
    ? [fittedHeader, ...body].join(SECTION_SEPARATOR) + footer
    : maxBytes >= markerBytes ? FORK_CONTEXT_END_MARKER : ''

  return {
    conversationId: targetConversationId,
    sourceConversationId: opts.sourceConversationId,
    sourceTitle: safeTitle,
    forkTurnIndex: effectiveTurn,
    systemMessage,
    createdAt: opts.now ?? Date.now(),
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
 * 将当前视口已挂载的 DOM 回复（可能是长对话末尾懒加载切片）单调对齐到完整日志的真实 1-based 轮次号。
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

  if (matchedPos.length === 0) {
    const base = Math.max(0, n - m)
    return mounted.map((_, idx) => base + idx + 1)
  }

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
 * 守护进程侧二次兜底校验：
 * 若前端传入的 `turnIndexHint` 本身与文本指纹高度吻合，则直接信任它（避免重复短回复错绑到后续轮次）；
 * 若不吻合（例如懒加载未拉完元数据前发出的旧下标），再选取高置信匹配轮次（同分优先最贴近 `turnIndexHint`）。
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
  let hintScore = 0
  const validHint =
    typeof turnIndexHint === 'number' &&
    Number.isFinite(turnIndexHint) &&
    turnIndexHint >= 1 &&
    turnIndexHint <= meta.turns.length
      ? Math.floor(turnIndexHint)
      : undefined

  for (const turn of meta.turns) {
    const score = scoreProbeAgainstTurn(probe, turn)
    if (validHint !== undefined && turn.turnIndex === validHint) {
      hintScore = score
    }
    if (score > bestScore) {
      bestScore = score
      bestTurn = turn.turnIndex
    } else if (score === bestScore && score >= 80 && bestTurn !== undefined) {
      if (validHint !== undefined) {
        const curDist = Math.abs(turn.turnIndex - validHint)
        const bestDist = Math.abs(bestTurn - validHint)
        if (curDist < bestDist) bestTurn = turn.turnIndex
      } else if (turn.turnIndex > bestTurn) {
        bestTurn = turn.turnIndex
      }
    }
  }

  if (validHint !== undefined && hintScore >= 80 && hintScore >= bestScore - 5) {
    return validHint
  }
  return bestScore >= 80 && bestTurn !== undefined ? bestTurn : turnIndexHint
}
