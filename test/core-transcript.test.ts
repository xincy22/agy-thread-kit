import { describe, expect, it } from 'vitest'
import {
  buildForkHydrationPayload,
  cleanUserContent,
  extractInheritedForkContext,
  parseHydrationSystemMessageTurns,
  parseTranscriptTurns,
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
    expect(hydration.userMarkdown).toContain('conversation://parent-1')
    expect(hydration.userMarkdown).toContain('Turn #1')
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

  it('reconstructs structured turns from hydration systemMessage as a fallback', () => {
    const hydration = buildForkHydrationPayload('child-fb', {
      sourceConversationId: 'parent-fb',
      sourceTitle: 'Design Review',
      turns: [
        {
          turnIndex: 1,
          userStepIndex: 0,
          assistantStepIndex: 2,
          userText: 'Audit the layout',
          assistantText: 'Found 2 issues in header.',
          toolNames: ['read_file', 'run_command'],
        },
        {
          turnIndex: 2,
          userStepIndex: 3,
          assistantStepIndex: 3,
          userText: 'Fix them right now',
          assistantText: '',
          toolNames: ['edit_file'],
        },
      ],
      forkTurnIndex: 2,
    })

    const recovered = parseHydrationSystemMessageTurns(
      hydration.systemMessage,
      'parent-fb',
      'Design Review',
    )
    expect(recovered).toHaveLength(2)
    expect(recovered[0]).toMatchObject({
      sourceConversationId: 'parent-fb',
      sourceTitle: 'Design Review',
      turnIndex: 1,
      userText: 'Audit the layout',
      assistantText: 'Found 2 issues in header.',
      toolNames: ['read_file', 'run_command'],
    })
    expect(recovered[1]).toMatchObject({
      turnIndex: 2,
      userText: 'Fix them right now',
      assistantText: '',
      toolNames: ['edit_file'],
    })
  })
})
