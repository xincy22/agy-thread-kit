import { describe, expect, it } from 'vitest'
import {
  buildForkHydrationPayload,
  cleanUserContent,
  extractHeadTailKey,
  extractInheritedForkContext,
  matchMountedResponsesToTurns,
  parseTranscriptBundle,
  parseTranscriptTurns,
  parseTranscriptTurnsMeta,
  resolveTurnIndexFromHints,
  sliceTurnsUpTo,
} from '../src/core/transcript.ts'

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
})
