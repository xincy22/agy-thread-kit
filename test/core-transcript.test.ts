import { describe, expect, it } from 'vitest'
import {
  buildForkHydrationPayload,
  cleanUserContent,
  DEFAULT_MAX_HYDRATION_BYTES,
  extractHeadTailKey,
  extractInheritedForkContext,
  FORK_CONTEXT_END_MARKER,
  FORK_CONTEXT_MARKER,
  HOST_TRUNCATION_MARKER,
  matchMountedResponsesToTurns,
  parseTranscriptBundle,
  parseTranscriptTurns,
  parseTranscriptTurnsMeta,
  resolveModelUpToStep,
  resolveTurnIndexFromHints,
  sliceTurnsUpTo,
  truncateUtf8Bytes,
  utf8ByteLength,
} from '../src/core/transcript.ts'

function hydrateSteps(
  steps: readonly object[],
  options: Partial<Parameters<typeof buildForkHydrationPayload>[1]> = {},
): string {
  const bundle = parseTranscriptBundle('parent', steps.map((step) => JSON.stringify(step)).join('\n'))
  return buildForkHydrationPayload('child', {
    sourceConversationId: 'parent',
    sourceTitle: 'Transcript',
    turns: bundle.turns,
    checkpoints: bundle.checkpoints,
    ...options,
  }).systemMessage
}

describe('core/transcript', () => {
  it('strips Antigravity wrapper tags from USER_INPUT content', () => {
    const raw = [
      '<USER_REQUEST>',
      'Fix the bug in parser.ts',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-11-30',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'Changed model',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n')

    expect(cleanUserContent(raw)).toBe('Fix the bug in parser.ts')
  })

  it('parses logical turns and slices up to requested historical turn', () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nStep one prompt\n</USER_REQUEST>',
        created_at: '2026-11-30T01:00:00Z',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        content: 'huge file output ignored in summary',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        content: 'Answer 1: all good.',
      }),
      'not valid json line',
      JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nStep two prompt\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        content: 'Answer 2: refactored.',
      }),
    ].join('\n')

    const turns = parseTranscriptTurns(lines)
    expect(turns).toHaveLength(2)
    expect(turns[0]).toMatchObject({
      turnIndex: 1,
      userStepIndex: 0,
      assistantStepIndex: 3,
      userText: 'Step one prompt',
      assistantText: 'Answer 1: all good.',
      toolNames: ['read_file'],
    })

    const sliced = sliceTurnsUpTo(turns, 1)
    expect(sliced).toHaveLength(1)
    expect(sliced[0].assistantText).toBe('Answer 1: all good.')

    const hydration = buildForkHydrationPayload('child-1', {
      sourceConversationId: 'parent-1',
      sourceTitle: 'Architecture [v1]',
      turns,
      forkTurnIndex: 1,
    })
    expect(hydration.forkTurnIndex).toBe(1)
    expect(hydration.systemMessage).toContain('Step one prompt')
    expect(hydration.systemMessage).toContain('Answer 1: all good.')
    expect(hydration.systemMessage).not.toContain('Step two prompt')
    expect(hydration.systemMessage).toContain('parent-1')
    expect(hydration.systemMessage).toContain('Turn #1')
  })

  it('gracefully handles empty transcript and budget truncation across many turns', () => {
    const empty = buildForkHydrationPayload('child-empty', {
      sourceConversationId: 'parent-empty',
      sourceTitle: 'Empty',
      turns: [],
      forkTurnIndex: 2,
    })
    expect(empty.systemMessage).toContain('No earlier transcript turns')

    const manyTurns = Array.from({ length: 6 }, (_, i) => ({
      turnIndex: i + 1,
      userStepIndex: i * 2,
      assistantStepIndex: i * 2 + 1,
      userText: `Prompt ${i + 1}: ` + 'x'.repeat(1500),
      assistantText: `Reply ${i + 1}: ` + 'y'.repeat(1500),
      toolNames: [],
    }))

    const bounded = buildForkHydrationPayload('child-2', {
      sourceConversationId: 'parent-2',
      sourceTitle: 'Long Chat',
      turns: manyTurns,
      forkTurnIndex: 6,
      maxChars: 5000,
    })
    expect(bounded.systemMessage.length).toBeLessThanOrEqual(5000)
    expect(bounded.systemMessage).toContain('Turn 1')
    expect(bounded.systemMessage).toContain('Turn 6')
    expect(bounded.systemMessage).toContain('abbreviated')
  })

  it('counts and truncates UTF-8 without splitting characters or exceeding explicit byte budgets', () => {
    expect(utf8ByteLength('Aé中🧭')).toBe(Buffer.byteLength('Aé中🧭', 'utf8'))
    expect(truncateUtf8Bytes('Aé中🧭ending', 9, '…')).toBe('Aé中…')
    expect(truncateUtf8Bytes('🧭abc', 3)).toBe('')
    expect(truncateUtf8Bytes('abc', 1, '…')).toBe('a')
    expect(truncateUtf8Bytes('abc', 0, '…')).toBe('')

    const markerBytes = utf8ByteLength(FORK_CONTEXT_END_MARKER)
    for (const maxBytes of [0, markerBytes - 1, markerBytes, 64, 256, 500]) {
      const message = hydrateSteps([
        { step_index: 0, type: 'USER_INPUT', content: '用户的问题' },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: '答复🧭'.repeat(500) },
      ], { maxBytes, maxChars: 5000 })
      expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(maxBytes)
      if (maxBytes >= markerBytes) expect(message.endsWith(FORK_CONTEXT_END_MARKER)).toBe(true)
    }
  })

  it('fits a native checkpoint and all recent turns from a 46-turn multilingual transcript', () => {
    const summary = `Compacted decisions: ${'方案。'.repeat(2434)} 完整摘要结尾`
    const steps: object[] = []
    for (let turn = 1; turn <= 46; turn++) {
      steps.push(
        { step_index: turn * 3, type: 'USER_INPUT', content: `Question ${turn}：为什么？` },
        { step_index: turn * 3 + 1, type: 'PLANNER_RESPONSE', content: `Reply ${turn}：${'分析🧭'.repeat(95)} final conclusion ${turn}` },
      )
      if (turn === 32) steps.push({ step_index: 98, type: 'CHECKPOINT', content: summary })
    }

    const message = hydrateSteps(steps, {
      forkTurnIndex: 46,
      sourceTranscriptPath: 'C:\\Antigravity\\transcript_full.jsonl',
    })
    expect(utf8ByteLength(message)).toBeLessThanOrEqual(DEFAULT_MAX_HYDRATION_BYTES)
    expect(Buffer.byteLength(message, 'utf8')).toBe(utf8ByteLength(message))
    expect(message).toContain('C:\\Antigravity\\transcript_full.jsonl')
    expect(message).toContain('step_index <= 139')
    expect(message).toContain('## Compacted Prior Context (up to step 98)')
    expect(message).toContain(summary)
    expect(message).toContain('Question 33')
    expect(message).toContain('final conclusion 46')
    expect(message.indexOf('Question 33')).toBeLessThan(message.indexOf('final conclusion 46'))
    expect(message).not.toContain('Question 32')
    expect(message).not.toContain('Question 1：')
    expect(message).not.toContain(HOST_TRUNCATION_MARKER)
    expect(message.endsWith(FORK_CONTEXT_END_MARKER)).toBe(true)
  })

  it('replays only post-checkpoint assistant steps for a turn that spans compaction', () => {
    const createdAt = '2026-11-30T01:00:00Z'
    const steps = [
      { step_index: 0, type: 'USER_INPUT', content: 'PRE_COMPACTION_USER' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'PRE_COMPACTION_ASSISTANT', model: 'model-x' },
      { step_index: 2, type: 'CHECKPOINT', content: 'Checkpoint explains the work so far.', created_at: createdAt },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Resumed the work.', model: 'model-y' },
      { step_index: 4, type: 'PLANNER_RESPONSE', content: 'Finished the work.' },
      { step_index: 5, type: 'USER_INPUT', content: 'Next objective' },
      { step_index: 6, type: 'PLANNER_RESPONSE', content: 'Next reply' },
    ]
    const bundle = parseTranscriptBundle('parent', steps.map((step) => JSON.stringify(step)).join('\n'))
    expect(bundle.checkpoints).toEqual([{ stepIndex: 2, content: steps[2].content, createdAt }])
    expect(bundle.turns[0]).toMatchObject({
      model: 'model-y',
      assistantSteps: [
        { stepIndex: 1, text: 'PRE_COMPACTION_ASSISTANT', model: 'model-x' },
        { stepIndex: 3, text: 'Resumed the work.', model: 'model-y' },
        { stepIndex: 4, text: 'Finished the work.' },
      ],
    })
    expect(resolveModelUpToStep(bundle, 0)).toBeUndefined()
    expect(resolveModelUpToStep(bundle, 2)).toBe('model-x')
    expect(resolveModelUpToStep(bundle, 4)).toBe('model-y')
    expect(resolveModelUpToStep(bundle)).toBe('model-y')

    const message = hydrateSteps(steps)
    expect(message).toContain('### Turn 1 (continued after compaction)\n\n**Assistant:**\nResumed the work.\n\nFinished the work.')
    expect(message).toContain('### Turn 2\n\n**User:**\nNext objective')
    expect(message).not.toContain('PRE_COMPACTION')
    expect(hydrateSteps(steps, { forkStepIndex: 3 })).not.toContain('Finished the work.')
  })

  it('ignores checkpoints and planner steps beyond an explicit cut, even in the selected turn', () => {
    const message = hydrateSteps([
      { step_index: 0, type: 'USER_INPUT', content: 'Selected question' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Selected partial reply' },
      { step_index: 2, type: 'CHECKPOINT', content: 'FUTURE_CHECKPOINT' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'FUTURE_REPLY', tool_calls: [{ name: 'FUTURE_TOOL' }] },
      { step_index: 4, type: 'USER_INPUT', content: 'FUTURE_USER' },
    ], { forkStepIndex: 1 })
    expect(message).toContain('right after Turn #1')
    expect(message).toContain('Selected question')
    expect(message).toContain('Selected partial reply')
    expect(message).not.toContain('Compacted Prior Context')
    expect(message).not.toContain('FUTURE_')
  })

  it('trims an oversized checkpoint before sacrificing a 6 KB selected reply', () => {
    const summary = `Baseline begins. ${'旧'.repeat(14_000)} BASELINE_END`
    const reply = `Beginning of reply. ${'新'.repeat(2_000)} Selected ending.`
    const message = hydrateSteps([
      { step_index: 0, type: 'CHECKPOINT', content: 'Older checkpoint' },
      { step_index: 1, type: 'CHECKPOINT', content: summary },
      { step_index: 2, type: 'USER_INPUT', content: 'Oldest post-cp question' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: '远'.repeat(4000) },
      { step_index: 4, type: 'USER_INPUT', content: 'Earlier question' },
      { step_index: 5, type: 'PLANNER_RESPONSE', content: '繁'.repeat(8000) },
      { step_index: 6, type: 'USER_INPUT', content: 'Recent question' },
      { step_index: 7, type: 'PLANNER_RESPONSE', content: 'Recent developments' },
      { step_index: 8, type: 'USER_INPUT', content: 'Selected question' },
      { step_index: 9, type: 'PLANNER_RESPONSE', content: reply },
    ])
    expect(message).toContain('Compacted Prior Context (up to step 1)')
    expect(message).toContain('Baseline begins.')
    expect(message).toContain(reply)
    expect(message).toContain('Recent developments')
    // Oversized penultimate turn is abbreviated into available space instead of being wasted, while even older turns may abbreviate/omit cleanly
    expect(message).toContain('Earlier question')
    expect(message).not.toContain('BASELINE_END')
    expect(message).not.toContain('Older checkpoint')
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(DEFAULT_MAX_HYDRATION_BYTES)
    expect(message.endsWith(FORK_CONTEXT_END_MARKER)).toBe(true)
  })

  it('keeps the original objective and selected reply from a non-compacted transcript over 100 KB', () => {
    const steps: object[] = []
    const reply = `${'结论🧭'.repeat(1200)} 切点的完整结尾。`
    for (let turn = 1; turn <= 24; turn++) {
      steps.push(
        { step_index: turn * 2, type: 'USER_INPUT', content: turn === 1 ? '最初的项目目标' : `问题 ${turn}` },
        { step_index: turn * 2 + 1, type: 'PLANNER_RESPONSE', content: turn === 24 ? reply : '详细的推导😊'.repeat(500) },
      )
    }
    expect(Buffer.byteLength(JSON.stringify(steps), 'utf8')).toBeGreaterThan(100_000)
    const message = hydrateSteps(steps)
    expect(message).toContain('最初的项目目标')
    expect(message).toContain('### Turn 24')
    expect(message).toContain(reply)
    expect(message).toContain('Earlier turns abbreviated')
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(DEFAULT_MAX_HYDRATION_BYTES)
    expect(message).not.toMatch(/[\uD800-\uDFFF]/u)
    expect(message.endsWith(FORK_CONTEXT_END_MARKER)).toBe(true)
  })

  it('rejects damaged ancestor context and extracts a later clean rescue without its footer', () => {
    const context = `${FORK_CONTEXT_MARKER}conversation parent right after Turn #1.\n\nAncestor reply.`
    const damaged = JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: `${context}\n<truncated 123 bytes>\n\nNOTE: The output was truncated.`,
    })
    const rescued = JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n${context}\n\n${FORK_CONTEXT_END_MARKER}\n</SYSTEM_MESSAGE>`,
    })
    expect(extractInheritedForkContext(damaged)).toBeUndefined()
    expect(extractInheritedForkContext(`${damaged}\n${rescued}`)).toBe(context)
  })

  it('preserves literal </USER_REQUEST> in prompts, joins multi-step assistant replies, and carries inherited ancestor context', () => {
    const nested = cleanUserContent(
      '<USER_REQUEST>\nFix regex for </USER_REQUEST> tag parsing\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
    )
    expect(nested).toBe('Fix regex for </USER_REQUEST> tag parsing')

    const multiStepJsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: 'This conversation was forked from "Root" (conversationId: root-1) right after Turn #1.\n\n### Turn 1\nOriginal root discussion.',
      }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\nContinue on branch\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Found root cause in parser.' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Applied fix and verified tests.' }),
    ].join('\n')

    const inherited = extractInheritedForkContext(multiStepJsonl)
    expect(inherited).toContain('Original root discussion.')

    const turns = parseTranscriptTurns(multiStepJsonl)
    expect(turns).toHaveLength(1)
    expect(turns[0].assistantText).toContain('Found root cause in parser.')
    expect(turns[0].assistantText).toContain('Applied fix and verified tests.')

    const grandchild = buildForkHydrationPayload('grandchild-1', {
      sourceConversationId: 'child-1',
      sourceTitle: 'Branch 1',
      turns,
      forkTurnIndex: 1,
      inheritedContext: inherited,
    })
    expect(grandchild.systemMessage).toContain('Inherited Ancestor Context')
    expect(grandchild.systemMessage).toContain('Original root discussion.')
    expect(grandchild.systemMessage).toContain('Applied fix and verified tests.')

    // Even with zero turns on child, inherited ancestor context is preserved without empty-branch placeholder
    const emptyChildFork = buildForkHydrationPayload('grandchild-2', {
      sourceConversationId: 'child-empty',
      sourceTitle: 'Empty Child',
      turns: [],
      forkTurnIndex: 1,
      inheritedContext: inherited,
    })
    expect(emptyChildFork.systemMessage).toContain('Original root discussion.')
    expect(emptyChildFork.systemMessage).not.toContain('No earlier transcript turns')
  })

  it('extracts inherited fork context from real Antigravity PreInvocation SYSTEM_MESSAGE wrappers, extracts lastModel in single pass, and respects turnIndexHint on duplicate short replies', () => {
    const realWrapper = [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\nThis conversation was forked from conversation root-99 right after Turn #3 (title: "Core Plan").\n\n### Turn 1\nReal ancestor discussion.\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\nFix A\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', content: '好的，已完成修复，测试全部通过。' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '<USER_REQUEST>\nFix B\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', content: '好的，已完成修复，测试全部通过。' }),
    ].join('\n')

    const extracted = extractInheritedForkContext(realWrapper)
    expect(extracted).toContain('This conversation was forked from conversation root-99')
    expect(extracted).toContain('Real ancestor discussion.')

    const bundle = parseTranscriptBundle('conv-real', realWrapper)
    expect(bundle.turns).toHaveLength(2)
    expect(bundle.lastModel).toBe('gemini-4-neon-xhigh')

    // Duplicate short reply: when frontend hint=1 matches Turn #1, backend MUST keep Turn #1 instead of jumping to Turn #2
    const keepHint = resolveTurnIndexFromHints(
      bundle.meta,
      1,
      '好的，已完成修复，测试全部通过。',
      '好的，已完成修复，测试全部通过。',
    )
    expect(keepHint).toBe(1)
  })

  it('aligns lazy-loaded tail DOM responses in a 38-turn conversation to exact transcript turn numbers', () => {
    const lines: string[] = []
    for (let t = 1; t <= 38; t++) {
      lines.push(
        JSON.stringify({
          step_index: t * 3,
          type: 'USER_INPUT',
          content: `<USER_REQUEST>\n第 ${t} 轮需求：处理模块 mod_${t}\n</USER_REQUEST>`,
        }),
      )
      if (t === 38) {
        lines.push(
          JSON.stringify({
            step_index: t * 3 + 1,
            type: 'PLANNER_RESPONSE',
            content: '分层与三模块解耦审计已通过，准备跑单测。',
          }),
        )
        lines.push(
          JSON.stringify({
            step_index: t * 3 + 2,
            type: 'PLANNER_RESPONSE',
            content:
              '### TL;DR\n\n已彻底切换为 **DSH 风格极简异步 PTC**，详见 [loop.py](file:///c:/repo/loop.py)，看完告诉我那几处不稳定点怎么定夺。',
          }),
        )
      } else {
        lines.push(
          JSON.stringify({
            step_index: t * 3 + 1,
            type: 'PLANNER_RESPONSE',
            content: `已完成第 ${t} 轮修改，详见 [file_${t}.py](file:///c:/repo/file_${t}.py)。`,
          }),
        )
      }
    }

    const meta = parseTranscriptTurnsMeta('conv-long-38', lines.join('\n'))
    expect(meta.totalTurns).toBe(38)

    // Simulate Antigravity lazy-loading only the last 2 turns (#37 and #38) as rendered plain text (Markdown stripped)
    const dom37 = extractHeadTailKey('已完成第 37 轮修改，详见 file_37.py。')
    const dom38 = extractHeadTailKey(
      'TL;DR 已彻底切换为 DSH 风格极简异步 PTC，详见 loop.py，看完告诉我那几处不稳定点怎么定夺。',
    )
    const aligned = matchMountedResponsesToTurns(
      [
        { headKey: dom37.head, tailKey: dom37.tail, userKey: extractHeadTailKey('第 37 轮需求：处理模块 mod_37').head },
        { headKey: dom38.head, tailKey: dom38.tail, userKey: extractHeadTailKey('第 38 轮需求：处理模块 mod_38').head },
      ],
      meta,
    )
    expect(aligned).toEqual([37, 38])

    // Backend hint disambiguation overrides stale DOM index (2) back to exact turn 38
    const resolved = resolveTurnIndexFromHints(
      meta,
      2,
      'TL;DR 已彻底切换为 DSH 风格极简异步 PTC',
      '详见 loop.py，看完告诉我那几处不稳定点怎么定夺。',
      '第 38 轮需求：处理模块 mod_38',
    )
    expect(resolved).toBe(38)
  })

  it('ignores GENERIC tool outputs containing fork markers (H-2), preserves full anchor turn up to 12K chars (M-6), and fast-slices long head/tail keys (M-2)', () => {
    const genericWithMarker = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nRead source file\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        content: 'const marker = "This conversation was forked from conversation fake-99 right after Turn #1."',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        content: 'Checked file.',
      }),
    ].join('\n')
    expect(extractInheritedForkContext(genericWithMarker)).toBeUndefined()

    // Anchor turn with 7500 chars must NOT be chopped at 4000 chars
    const anchorEndMarker = 'FINAL_ANCHOR_CONCLUSION_98765'
    const longAnchor = `${'A'.repeat(7200)} ${anchorEndMarker}`
    const anchorPayload = buildForkHydrationPayload('child-anchor', {
      sourceConversationId: 'root-anchor',
      sourceTitle: 'Anchor Test',
      turns: [
        { turnIndex: 1, userStepIndex: 0, assistantStepIndex: 1, userText: 'Init', assistantText: 'Done', toolNames: [] },
        { turnIndex: 2, userStepIndex: 2, assistantStepIndex: 3, userText: 'Audit', assistantText: longAnchor, toolNames: [] },
      ],
      forkTurnIndex: 2,
    })
    expect(anchorPayload.systemMessage).toContain(anchorEndMarker)

    // Fast window extraction on 20KB string preserves exact head and tail keys
    const huge = `HeadUniquePrefix123 ${'middle '.repeat(3000)} TailUniqueSuffix987`
    const ht = extractHeadTailKey(huge)
    expect(ht.head.startsWith('headuniqueprefix123')).toBe(true)
    expect(ht.tail.endsWith('tailuniquesuffix987')).toBe(true)
  })

  it('prefers footer-terminated rescue, allows quoted truncation prose, returns unused anchor budget, abbreviates oversized recent turns, and keeps in-range tools', () => {
    // 1. Prefer complete footer-terminated rescue over earlier footerless injection; allow literal "<truncated " inside prose
    const rescueLog = [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: 'This conversation was forked from conversation root-1 right after Turn #2.\n\nIncomplete early try',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        content:
          '<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\nThis conversation was forked from conversation root-1 right after Turn #2.\n\nWe discussed why logs showed `<truncated 28492 bytes>` earlier.\n\n<!-- thread-kit:fork-end -->\n</SYSTEM_MESSAGE>',
      }),
    ].join('\n')
    const extracted = extractInheritedForkContext(rescueLog)
    expect(extracted).toContain('<truncated 28492 bytes>')
    expect(extracted).not.toContain('Incomplete early try')

    // 2. Oversized user prompt + short assistant reply gives unused budget back to user prompt
    const longPrompt = `PROMPT_START ${'提问内容'.repeat(4000)} PROMPT_TAIL`
    const promptPayload = buildForkHydrationPayload('child-long-prompt', {
      sourceConversationId: 'parent-prompt',
      sourceTitle: 'Long Prompt',
      turns: [
        {
          turnIndex: 1,
          userStepIndex: 0,
          assistantStepIndex: 1,
          userText: longPrompt,
          assistantText: '好的。',
          toolNames: [],
        },
      ],
      forkTurnIndex: 1,
      maxBytes: 20_000,
    })
    expect(Buffer.byteLength(promptPayload.systemMessage, 'utf8')).toBeGreaterThan(15_000)
    expect(Buffer.byteLength(promptPayload.systemMessage, 'utf8')).toBeLessThanOrEqual(20_000)
    expect(promptPayload.systemMessage).toContain('好的。')

    // 3. Oversized penultimate turn is abbreviated instead of breaking early and wasting remaining budget
    const fourTurnsPayload = buildForkHydrationPayload('child-oversized-mid', {
      sourceConversationId: 'parent-mid',
      sourceTitle: 'Oversized Penultimate',
      turns: [
        { turnIndex: 1, userStepIndex: 0, assistantStepIndex: 1, userText: 'Goal 1', assistantText: 'Ack 1', toolNames: [] },
        { turnIndex: 2, userStepIndex: 2, assistantStepIndex: 3, userText: 'Step 2 Q', assistantText: 'Step 2 unique answer', toolNames: [] },
        { turnIndex: 3, userStepIndex: 4, assistantStepIndex: 5, userText: 'Step 3 Q', assistantText: `S3_HEAD ${'冗长正文'.repeat(4000)} S3_TAIL`, toolNames: [] },
        { turnIndex: 4, userStepIndex: 6, assistantStepIndex: 7, userText: 'Step 4 Q', assistantText: 'Final anchor reply', toolNames: [] },
      ],
      forkTurnIndex: 4,
      maxBytes: 20_000,
    })
    expect(fourTurnsPayload.systemMessage).toContain('Step 2 unique answer')
    expect(fourTurnsPayload.systemMessage).toContain('S3_HEAD')
    expect(fourTurnsPayload.systemMessage).toContain('S3_TAIL')
    expect(fourTurnsPayload.systemMessage).toContain('Final anchor reply')
    expect(Buffer.byteLength(fourTurnsPayload.systemMessage, 'utf8')).toBeLessThanOrEqual(20_000)

    // 4. Mid-turn checkpoint keeps only in-range planner toolNames (even for tool-only post-checkpoint step)
    const midToolJsonl = [
      JSON.stringify({ step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>\nRun checks\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'pre_cp_tool' }], content: 'before cp' }),
      JSON.stringify({ step_index: 12, type: 'CHECKPOINT', content: 'Compacted summary up to 12.' }),
      JSON.stringify({ step_index: 13, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'post_cp_tool' }], content: '' }),
      JSON.stringify({ step_index: 14, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'future_tool' }], content: 'after cut' }),
    ].join('\n')
    const bundle = parseTranscriptBundle('conv-mid-tools', midToolJsonl)
    const slicedPayload = buildForkHydrationPayload('child-mid-tools', {
      sourceConversationId: 'conv-mid-tools',
      sourceTitle: 'Mid Tools',
      turns: bundle.turns,
      checkpoints: bundle.checkpoints,
      forkTurnIndex: 1,
      forkStepIndex: 13,
    })
    expect(slicedPayload.systemMessage).toContain('post_cp_tool')
    expect(slicedPayload.systemMessage).not.toContain('pre_cp_tool')
    expect(slicedPayload.systemMessage).not.toContain('future_tool')
  })
})
