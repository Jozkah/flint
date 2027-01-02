import { describe, it, expect, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { APP_NOTE, userRequests } from '../appNotes'
import {
  clipToolResultsToFit,
  compactHistory,
  compactToFit,
  compactionOf,
  compactionTriggerTokens,
  DEFAULT_COMPACT_THRESHOLD,
  estimateHistoryTokens,
  hasUnresolvedToolCall,
  isContextLengthError,
  isSummaryMessage,
  leastToSumUp,
  planCompaction,
  resolveAutoCompact,
  compactionHeadroom,
  summaryMessage,
  thresholdTokens,
  transcriptForSummary,
  withoutMiddle,
} from '../compaction'
import { ContextOverflowError } from '../coworkBudget'
import { userEditNotice } from '../coworkCodeEdit'
import { expandCommand, type SlashCatalogEntry } from '../slashCommands'

const text = (id: string, role: UIMessage['role'], body: string): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text: body }] }) as UIMessage

const toolCall = (
  id: string,
  callId: string,
  resolved: boolean
): UIMessage =>
  ({
    id,
    role: 'assistant',
    parts: [
      {
        type: 'tool-read',
        toolCallId: callId,
        input: { path: `${callId}.txt` },
        state: resolved ? 'output-available' : 'input-available',
        ...(resolved ? { output: `contents of ${callId}` } : {}),
      },
    ],
  }) as unknown as UIMessage

/** A conversation of `turns` user/assistant pairs. */
const chat = (turns: number): UIMessage[] =>
  Array.from({ length: turns }, (_, i) => [
    text(`u${i}`, 'user', `question ${i}`),
    text(`a${i}`, 'assistant', `answer ${i}`),
  ]).flat()

/** Every tool part in `messages` sits in the same message as its result. */
const noSplitPairs = (messages: UIMessage[]) => {
  for (const m of messages) {
    for (const p of m.parts as Array<{ type: string; toolCallId?: string; state?: string }>) {
      if (p.type.startsWith('tool-') && p.state === 'output-available') {
        expect(p).toHaveProperty('output')
      }
    }
  }
}

describe('threshold math', () => {
  it('compacts at the default share of the window', () => {
    expect(DEFAULT_COMPACT_THRESHOLD).toBe(0.8)
    expect(thresholdTokens(100_000)).toBe(80_000)
  })

  it('honours a custom threshold, clamped to a sane range', () => {
    expect(thresholdTokens(10_000, 0.5)).toBe(5_000)
    expect(thresholdTokens(10_000, 5)).toBe(10_000)
    expect(thresholdTokens(10_000, 0)).toBe(1_000)
  })

  it('never lets the trigger sit inside the reply reserve', () => {
    // A 95% share of a 100,000 window is 95,000, but the reply's 10,000 are
    // kept free.
    expect(compactionTriggerTokens(100_000, 10_000, 0.95)).toBeLessThan(90_000)
  })

  it('derives headroom from recent growth, capped at a quarter of the window', () => {
    expect(compactionHeadroom([], 100_000)).toBe(0)
    expect(compactionHeadroom([400, 2_000, 100], 100_000)).toBe(2_500)
    expect(compactionHeadroom([90_000], 100_000)).toBe(25_000)
    expect(compactionHeadroom([1_000], null)).toBe(0)
  })

  it('never compacts against an unknown window', () => {
    expect(thresholdTokens(0)).toBe(Number.POSITIVE_INFINITY)
    expect(compactionTriggerTokens(0, 1_000)).toBe(Number.POSITIVE_INFINITY)
  })
})

describe('resolveAutoCompact', () => {
  it('lets the model parameter win either way', () => {
    expect(resolveAutoCompact({ auto_compact: false }, true)).toBe(false)
    expect(resolveAutoCompact({ auto_compact: 'false' }, true)).toBe(false)
    expect(resolveAutoCompact({ auto_compact: true }, false)).toBe(true)
  })

  it('falls back to the policy when the parameter is not set', () => {
    expect(resolveAutoCompact({}, true)).toBe(true)
    expect(resolveAutoCompact(undefined, false)).toBe(false)
  })
})

describe('planCompaction', () => {
  it('keeps the system prompt and the most recent turns', () => {
    const system = text('sys', 'system', 'be brief')
    const plan = planCompaction([system, ...chat(6)], { keepRecent: 4 })!
    expect(plan.pinned).toEqual([system])
    expect(plan.keep.map((m) => m.id)).toEqual(['u4', 'a4', 'u5', 'a5'])
    expect(plan.summarize.map((m) => m.id)).toEqual([
      'u0', 'a0', 'u1', 'a1', 'u2', 'a2', 'u3', 'a3',
    ])
  })

  it('moves the cut back to the start of a user turn', () => {
    const plan = planCompaction(chat(6), { keepRecent: 3 })!
    // The last three are a4, u5, a5; the kept part starts at u4 instead.
    expect(plan.keep[0].id).toBe('u4')
    expect(plan.keep.map((m) => m.id)).toEqual(['u4', 'a4', 'u5', 'a5'])
  })

  it('folds mid-run when the only user turn is at the start', () => {
    const run = [
      text('u0', 'user', 'refactor the parser'),
      ...Array.from({ length: 10 }, (_, i) => toolCall(`s${i}`, `c${i}`, true)),
    ]
    const plan = planCompaction(run, { keepRecent: 4 })!
    expect(plan.keep.map((m) => m.id)).toEqual(['s6', 's7', 's8', 's9'])
    expect(plan.summarize[0].id).toBe('u0')
  })

  it('keeps every unresolved tool call and what follows it', () => {
    const run = [
      text('u0', 'user', 'go'),
      toolCall('s0', 'c0', true),
      toolCall('s1', 'c1', false),
      toolCall('s2', 'c2', true),
      toolCall('s3', 'c3', true),
      toolCall('s4', 'c4', true),
    ]
    const plan = planCompaction(run, { keepRecent: 1 })!
    expect(plan.keep.map((m) => m.id)).toEqual(['s1', 's2', 's3', 's4'])
    expect(plan.summarize.some(hasUnresolvedToolCall)).toBe(false)
  })

  it('never splits a tool call from its result', () => {
    const run = [
      text('u0', 'user', 'go'),
      ...Array.from({ length: 6 }, (_, i) => toolCall(`s${i}`, `c${i}`, true)),
    ]
    for (let keep = 1; keep <= 6; keep++) {
      const plan = planCompaction(run, { keepRecent: keep })!
      const keptCalls = plan.keep.flatMap((m) =>
        (m.parts as Array<{ toolCallId?: string }>).map((p) => p.toolCallId)
      )
      const foldedCalls = plan.summarize.flatMap((m) =>
        (m.parts as Array<{ toolCallId?: string }>).map((p) => p.toolCallId)
      )
      // No call id is on both sides of the cut.
      expect(keptCalls.filter((id) => id && foldedCalls.includes(id))).toEqual([])
      noSplitPairs(plan.keep)
    }
  })

  it('folds an earlier summary into the next one instead of stacking them', () => {
    const earlier = summaryMessage({
      summarizedCount: 5,
      summary: 'old',
      at: 1,
      reason: 'threshold',
    })
    const plan = planCompaction([earlier, ...chat(6)], { keepRecent: 2 })!
    expect(plan.summarize[0]).toBe(earlier)
    expect(plan.keep.some(isSummaryMessage)).toBe(false)
  })

  it('returns null when there is nothing to fold', () => {
    expect(planCompaction(chat(2), { keepRecent: 8 })).toBeNull()
    const earlier = summaryMessage({ summarizedCount: 3, summary: 's', at: 1, reason: 'manual' })
    expect(planCompaction([earlier, ...chat(1)], { keepRecent: 2 })).toBeNull()
  })
})

describe('compactHistory', () => {
  it('replaces the folded part with one summary and keeps the rest', async () => {
    const summarize = vi.fn(async () => 'the gist')
    const system = text('sys', 'system', 'rules')
    const out = (await compactHistory([system, ...chat(6)], {
      summarize,
      keepRecent: 2,
      reason: 'threshold',
      now: () => 42,
    }))!
    expect(out.messages[0]).toBe(system)
    expect(isSummaryMessage(out.messages[1])).toBe(true)
    expect(out.messages.slice(2).map((m) => m.id)).toEqual(['u5', 'a5'])
    expect(out.record).toEqual({
      summarizedCount: 10,
      summary: 'the gist',
      at: 42,
      reason: 'threshold',
    })
    expect(compactionOf(out.messages[1])).toEqual(out.record)
    expect(summarize.mock.calls[0][0]).toContain('question 0')
  })

  it('counts the messages an earlier summary already held', async () => {
    const earlier = summaryMessage({ summarizedCount: 7, summary: 'old', at: 1, reason: 'threshold' })
    const out = (await compactHistory([earlier, ...chat(4)], {
      summarize: async () => 'new',
      keepRecent: 2,
      reason: 'manual',
    }))!
    expect(out.record.summarizedCount).toBe(7 + 6)
  })

  it('still compacts when the summarizer fails', async () => {
    const out = (await compactHistory(chat(6), {
      summarize: async () => {
        throw new Error('model offline')
      },
      keepRecent: 2,
      reason: 'threshold',
    }))!
    expect(out.record.summary).toContain('question 0')
  })

  describe('without a summary from the model', () => {
    const digest = async (messages: UIMessage[], keepRecent = 1) =>
      (await compactHistory(messages, {
        summarize: async () => '',
        keepRecent,
        reason: 'threshold',
      }))!
    /** A page that was read, of forty paragraphs. */
    const page = (n: number) => {
      const read = toolCall(`p${n}`, `page-${n}`, true)
      const output = Array.from({ length: 40 }, (_, i) => `paragraph ${i} of ${n} ${'z'.repeat(90)}`)
      Object.assign(read.parts[0], { output: output.join('\n\n') })
      return read
    }

    // It kept the first line of each paragraph, of an earlier summary too: two
    // failures in a row, and nothing the conversation had established was left.
    it('keeps an earlier one whole, however often that happens', async () => {
      const earlier = [
        '**Key facts:**',
        '',
        '- The code word is "amber heron".',
        '- The keeper is Tobias Wendt.',
        '',
        '**Work still to do:**',
        '',
        '- Name the bird that flies the farthest.',
      ].join('\n')
      let messages = [
        summaryMessage(
          { summarizedCount: 7, summary: earlier, at: 1, reason: 'threshold' },
          'Which of them flies the farthest?'
        ),
      ]
      for (let n = 0; n < 5; n++) {
        const out = await digest([...messages, page(2 * n), page(2 * n + 1)])
        expect(out.record.summary).toContain(earlier)
        expect(out.record.summary).toContain(`page-${2 * n}`)
        expect(out.record.summary.match(/No summary could be written/g)).toHaveLength(1)
        expect(out.record.summary.length).toBeLessThanOrEqual(4000)
        expect(out.latestRequest).toBe('Which of them flies the farthest?')
        messages = out.messages.slice(0, 1)
      }
    })

    it('leaves room beside a long one for what came since', async () => {
      const long = { summarizedCount: 7, summary: 'known '.repeat(2000), at: 1, reason: 'manual' } as const
      const { summary } = (await digest([summaryMessage(long), page(1), page(2)])).record
      expect(summary).toContain('known known')
      expect(summary).toContain('page-1')
      expect(summary.length).toBeLessThanOrEqual(4000)
    })

    it('names every call, and leaves out what it brought back', async () => {
      const { parts } = page(1)
      const run = {
        ...text('a0', 'assistant', 'I read the pages.\nOne by one.\n\nThen I write.'),
        parts: [
          { type: 'text', text: 'I read the pages.\nOne by one.\n\nThen I write.' },
          ...parts,
          ...page(2).parts,
        ],
      } as UIMessage
      const out = await digest([text('u0', 'user', 'sum them up'), run, text('a1', 'assistant', 'ok')])
      expect(out.record.summary.split('\n').slice(-5)).toEqual([
        '- user: sum them up',
        '- assistant: I read the pages.',
        '- Then I write.',
        '- [tool read] {"path":"page-1.txt"}',
        '- [tool read] {"path":"page-2.txt"}',
      ])
    })

    it('loses its middle where there is too much, not what came last', async () => {
      const long = Array.from({ length: 60 }, (_, i) => text(`u${i}`, 'user', `ask ${i} ${'q'.repeat(150)}`))
      const { summary } = (await digest([...long, text('u', 'user', 'bye')])).record
      expect(summary).toContain('ask 0 ')
      expect(summary).toContain('ask 59 ')
      expect(summary).not.toContain('ask 30 ')
      expect(summary.length).toBeLessThanOrEqual(4000)
    })
  })

  it('carries a folded request verbatim when no user turn is kept', async () => {
    const run = [
      text('u0', 'user', 'refactor the parser, keep the API'),
      ...Array.from({ length: 6 }, (_, i) => toolCall(`s${i}`, `c${i}`, true)),
    ]
    const out = (await compactHistory(run, {
      summarize: async () => 'did some reads',
      keepRecent: 2,
      reason: 'threshold',
    }))!
    expect(out.latestRequest).toBe('refactor the parser, keep the API')
    const body = (out.messages[0].parts[0] as { text: string }).text
    expect(body).toContain('refactor the parser, keep the API')
  })

  // The app asks a run to go on in the user's place. That is not what the user
  // asked for, and the task must not be lost to it.
  it('carries the request on where only a note of the app is kept', async () => {
    const run = [
      text('u0', 'user', 'an essay on lighthouses, six headings'),
      text('a0', 'assistant', 'half of it'),
      { ...text('n0', 'user', 'Your previous reply was cut off.'), metadata: APP_NOTE },
    ]
    const opts = { summarize: async () => 'wrote half', keepRecent: 1, reason: 'threshold' as const }
    const once = (await compactHistory(run, opts))!
    expect(once.latestRequest).toBe('an essay on lighthouses, six headings')
    // And once more, when the note itself is folded.
    const twice = (await compactHistory(
      [
        ...once.messages,
        text('a1', 'assistant', 'more'),
        { ...text('n1', 'user', 'It was cut off again.'), metadata: APP_NOTE },
      ],
      opts
    ))!
    expect(twice.latestRequest).toBe('an essay on lighthouses, six headings')
  })

  // What the conversation was opened with went with the first summary. Asked for
  // it later, the model made it up from what the summaries said of it.
  describe('the request a conversation began with', () => {
    const opts = { summarize: async () => 'gist', keepRecent: 2, reason: 'threshold' as const }
    const body = (m: UIMessage) => (m.parts[0] as { text: string }).text
    const begun = [
      text('u0', 'user', 'split the page in two, `users` and /api'),
      text('a0', 'assistant', 'done'),
      text('u1', 'user', 'now the colours'),
      text('a1', 'assistant', 'done as well'),
      text('u2', 'user', 'and the tests'),
      text('a2', 'assistant', 'they pass'),
    ]
    const more = [text('u3', 'user', 'and the docs'), text('a3', 'assistant', 'written')]

    it('is kept word for word, and by every later summary', async () => {
      const once = (await compactHistory(begun, opts))!
      expect(once.messages.map((m) => m.id).slice(1)).toEqual(['u2', 'a2'])
      expect(body(once.messages[0])).toContain('split the page in two, `users` and /api')
      const twice = (await compactHistory([...once.messages, ...more], opts))!
      expect(body(twice.messages[0])).toContain('split the page in two, `users` and /api')
      expect(body(twice.messages[0])).not.toContain('now the colours')
    })

    it('is not taken for what the user wants now', async () => {
      const once = (await compactHistory(begun, opts))!
      expect(once.latestRequest).toBeNull()
      expect(userRequests(once.messages).map((m) => m.id)).toEqual(['u2'])
    })

    it('stands there once while it is the latest one too', async () => {
      const run = [begun[0], ...Array.from({ length: 6 }, (_, i) => toolCall(`s${i}`, `c${i}`, true))]
      const once = (await compactHistory(run, opts))!
      expect(body(once.messages[0]).split('split the page in two')).toHaveLength(2)
      const twice = (await compactHistory([...once.messages, ...more], opts))!
      expect(body(twice.messages[0])).toContain('split the page in two, `users` and /api')
    })

    it('loses its middle when it is very long', async () => {
      const long = { ...begun[0], parts: [{ type: 'text', text: `begin ${'x'.repeat(50_000)} end` }] }
      const once = (await compactHistory([long as UIMessage, ...begun.slice(1)], opts))!
      expect(body(once.messages[0])).toMatch(/begin x+\n\[\.\.\. [\d,]+ characters left out/)
      expect(body(once.messages[0]).length).toBeLessThan(1000)
      // While it is the latest as well, it is there whole, and not in part beside that.
      const run = [long as UIMessage, ...Array.from({ length: 6 }, (_, i) => toolCall(`s${i}`, `c${i}`, true))]
      expect(body((await compactHistory(run, opts))!.messages[0])).not.toContain('characters left out')
    })

    it('takes no room from what the next summary is told', async () => {
      const long = { ...begun[0], parts: [{ type: 'text', text: 'x'.repeat(5000) }] } as UIMessage
      const gist = `start ${'g'.repeat(3700)} very next step`
      const once = (await compactHistory([long, ...begun.slice(1)], { ...opts, summarize: async () => gist }))!
      const told = transcriptForSummary(once.messages.slice(0, 1))
      expect(told).toContain(gist)
      expect(told).not.toContain('first request, verbatim')
    })

    it('is no reason for another summary', async () => {
      const long = { ...begun[0], parts: [{ type: 'text', text: 'x'.repeat(5000) }] } as UIMessage
      const once = (await compactHistory([long, ...begun.slice(1)], opts))!
      const plain = (await compactHistory([summaryMessage(once.record), ...begun], opts))!
      const more = (m: UIMessage[]) => leastToSumUp(512, m) - estimateHistoryTokens(m.slice(0, 1))
      expect(leastToSumUp(512, begun)).toBe(512)
      expect(Math.abs(more(once.messages) - more(plain.messages))).toBeLessThanOrEqual(1)
    })

    // For some providers the summary is part of the system prompt.
    it.each([
      '\n\n---\nAttached files (their contents are below):\n\nnotes.md',
      '\n\n---\nMentioned conversations:\n\nanother chat',
      '\n\n---\nReferenced file contents:\n\nnotes.md',
      '\n\n[ATTACHED_FILES]\n- file_id: 1',
      '\n\nReferenced code from the project — a.ts (line 1):',
      `\n\n${userEditNotice([{ path: 'a.ts', where: 'real' }])}`,
    ])('does not take what the app added to it for the words of the user: %j', async (added) => {
      const sent = { ...begun[0], parts: [{ type: 'text', text: `read this${added}` }] } as UIMessage
      const first = body((await compactHistory([sent, ...begun.slice(1)], opts))!.messages[0])
      expect(first).toMatch(/see the summary\):\nread this$/)
    })

    it('is the command that was typed, not what it stands for', async () => {
      const command = { name: 'review', kind: 'command', body: 'Look at $ARGUMENTS with care.' } as SlashCatalogEntry
      const sent = { ...begun[0], parts: [{ type: 'text', text: expandCommand(command, 'src') }] } as UIMessage
      const first = body((await compactHistory([sent, ...begun.slice(1)], opts))!.messages[0])
      expect(first).toMatch(/see the summary\):\n\/review src$/)
    })

    it('is left out where there is little room for it', async () => {
      const first = async (room: number) => {
        const history = [text('u0', 'user', 'x'.repeat(500)), text('a0', 'assistant', 'y'.repeat(9000)), ...begun.slice(2)]
        const out = await compactToFit(history, {
          cuts: [{ keepRecent: 2, splitTurn: false }],
          trigger: 1000 + room,
          fixedTokens: 1000,
          summaryMaxTokens: 512,
          compact: (messages, cut) => compactHistory(messages, { ...opts, ...cut }),
        })
        return body(out!.messages[0]).includes('x'.repeat(500))
      }
      expect(await first(1500)).toBe(false)
      expect(await first(8000)).toBe(true)
    })

    it('is not guessed where an older summary does not hold it', async () => {
      const old = summaryMessage({ summarizedCount: 9, summary: 'gist', at: 1, reason: 'threshold' })
      const out = (await compactHistory([old, ...begun], opts))!
      expect(body(out.messages[0])).not.toContain('split the page in two')
    })
  })

  it('leaves no half of an emoji where it cuts', () => {
    for (let at = 0; at < 4; at++) {
      const cut = withoutMiddle('x'.repeat(at) + '😀'.repeat(40), 20, 9)
      expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    }
  })

  it('says how much of a long message it left out', () => {
    const t = transcriptForSummary([text('a0', 'assistant', `begin ${'x'.repeat(9000)} end`)])
    expect(t).toMatch(/begin x+\n\[\.\.\. 5,0\d\d characters left out of this transcript, not of the message \.\.\.\]\nx+ end/)
  })

  // The calls of a step are all in one message, those of a chat's reply as well.
  // Of five files opened at once the summarizer saw where the first one began
  // and the last one ended, and nothing of the others, not even their names.
  it('shows every call of a step, however much they brought back', () => {
    const files = ['one', 'two', 'three', 'four', 'five'].map((name) => ({
      type: 'dynamic-tool',
      toolName: 'read',
      toolCallId: name,
      state: 'output-available',
      input: { path: `${name}.log` },
      output: `${name} BEGINS ${'x'.repeat(20_000)} ${name} ENDS`,
    }))
    const short = { ...files[0], toolCallId: 'six', input: { path: 'six.log' }, output: 'six is empty' }
    const step = { id: 's', role: 'assistant', parts: [...files, short] } as unknown as UIMessage
    const seen = transcriptForSummary([step])
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      expect(seen).toContain(`[tool read] {"path":"${name}.log"}\n-> ${name} BEGINS`)
      expect(seen).toContain(`${name} ENDS`)
    }
    expect(seen).toContain('[tool read] {"path":"six.log"}\n-> six is empty')
    // No more of it than before.
    expect(seen.length).toBeLessThan(4_700)
  })

  it('names every call where there are too many to show', () => {
    const parts = Array.from({ length: 60 }, (_, n) => ({
      type: 'dynamic-tool',
      toolName: 'read',
      toolCallId: `c${n}`,
      state: 'output-available',
      input: { path: `part${n}.log` },
      output: 'x'.repeat(3_000),
    }))
    const seen = transcriptForSummary([{ id: 's', role: 'assistant', parts } as unknown as UIMessage])
    for (let n = 0; n < 60; n++) expect(seen).toContain(`{"path":"part${n}.log"}`)
    expect(seen.length).toBeLessThan(4_300)
  })

  it('describes tool calls and results for the summarizer', () => {
    const t = transcriptForSummary([toolCall('s0', 'c0', true)])
    expect(t).toContain('[tool read]')
    expect(t).toContain('contents of c0')
  })
})

describe('isContextLengthError', () => {
  it('recognises provider refusals for length', () => {
    expect(
      isContextLengthError(
        new Error("This model's maximum context length is 8192 tokens. However, you requested 9000 tokens")
      )
    ).toBe(true)
    expect(isContextLengthError(new Error('prompt is too long: 210000 tokens'))).toBe(true)
    expect(isContextLengthError({ message: 'context_length_exceeded' })).toBe(true)
    // llama-server's wording, with and without the two counts.
    expect(isContextLengthError('the request exceeds the available context size')).toBe(true)
    expect(isContextLengthError('input is larger than the max context size')).toBe(true)
    expect(
      isContextLengthError(
        new ContextOverflowError({ status: 'over', window: 10, projected: 20, reserve: 1, overBy: 11 })
      )
    ).toBe(true)
  })

  // The wording each service uses. One that is not recognised ends the chat or
  // the run, where compacting would have carried it on.
  it.each([
    ['Anthropic', 'prompt is too long: 213462 tokens > 200000 maximum'],
    [
      'Anthropic, with the reply',
      'input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000, decrease input length or `max_tokens` and try again',
    ],
    ['OpenAI', 'Your input exceeds the context window of this model. Please adjust your input and try again.'],
    [
      'OpenAI, newer models',
      'Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 281273 tokens. Please reduce the length of the messages.',
    ],
    ['LiteLLM', "Requested token count exceeds the model's maximum context length of 131072 tokens"],
    ['LiteLLM, before the call', 'litellm.ContextWindowExceededError: Context Window exceeded for given call.'],
    ['a compatible server', "Input length (265330) exceeds model's maximum context length (262144)."],
    ['Gemini', 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).'],
    ['xAI', "This model's maximum prompt length is 131072 but the request contains 537812 tokens."],
    ['Groq', 'Please reduce the length of the messages or completion.'],
    ['Cerebras', 'Please reduce the length of the messages or completion. Current length is 10889 while limit is 8192'],
    [
      'OpenRouter',
      "This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens (36000 of text input, 4000 in the output).",
    ],
    ['Poolside', 'Input length 300000 exceeds the maximum allowed input length of 262144 tokens.'],
    ['Together', "The input (300000 tokens) is longer than the model's context length (131072 tokens)."],
    [
      'LM Studio',
      'Trying to keep the first 5291 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.',
    ],
    ['LM Studio, newer', 'The number of tokens to keep from the initial prompt is greater than the context length.'],
    ['LM Studio, on MLX', 'Cannot truncate prompt with n_keep (5291) >= n_ctx (4096)'],
    ['Copilot', 'prompt token count of 140000 exceeds the limit of 128000'],
    ['MiniMax', 'invalid params, context window exceeds limit'],
    ['Kimi', 'Your request exceeded model token limit: 262144 (requested: 300000)'],
    ['DS4', 'Prompt has 140,000 tokens, but the configured context size is 131,072 tokens'],
    ['Mistral', 'Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length'],
    ['z.ai', 'Prompt too long'],
    ['z.ai, in China', 'Prompt exceeds max length'],
    ['Qwen', 'Range of input length should be [1, 129024]'],
    ['Ollama', 'prompt too long; exceeded max context length by 120 tokens'],
    ['Bedrock', 'Input is too long for requested model.'],
    ['TGI', '`inputs` tokens + `max_new_tokens` must be <= 4096. Given: 5000 `inputs` tokens and 512 `max_new_tokens`'],
    // Larger than the account may send in a whole minute: waiting never helps.
    [
      'Groq, on a small plan',
      'Request too large for model `llama-3.1-8b-instant` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 6000, Requested 6294, please reduce your message size and try again.',
    ],
    [
      'OpenAI, on a small plan',
      'Request too large for gpt-4o in organization org-x on tokens per min (TPM): Limit 30000, Requested 41234. The input or output tokens must be reduced in order to run successfully.',
    ],
  ])('recognises what %s says', (_who, message) => {
    expect(isContextLengthError(new Error(message))).toBe(true)
  })

  it('goes by the code or the status when the message does not say it', () => {
    const data = { error: { message: 'Bad request', code: 'context_length_exceeded' } }
    expect(isContextLengthError(Object.assign(new Error('Bad request'), { data }))).toBe(true)
    expect(
      isContextLengthError(Object.assign(new Error('Request Entity Too Large'), { statusCode: 413 }))
    ).toBe(true)
    expect(isContextLengthError(Object.assign(new Error('Bad request'), { statusCode: 400 }))).toBe(false)
  })

  it.each([
    'Too many tokens, please wait before trying again.',
    'Rate limit reached for model `llama-3.1-8b-instant` in organization `org_x` on tokens per minute (TPM): Limit 6000, Used 5900, Requested 1200. Please try again in 11s.',
    'You exceeded your current quota, please check your plan and billing details.',
    'max_tokens is too large: 200000. This model supports at most 16384 completion tokens.',
  ])('does not take it for one: %s', (message) => {
    expect(isContextLengthError(new Error(message))).toBe(false)
  })

  it('does not mistake other failures for it', () => {
    expect(isContextLengthError(new Error('429 rate limited'))).toBe(false)
    expect(isContextLengthError(null)).toBe(false)
  })

  it('does not treat a bare "too many tokens" throttle as a length refusal', () => {
    expect(isContextLengthError(new Error('Too many tokens per minute, slow down'))).toBe(false)
    expect(isContextLengthError(new Error('429: too many tokens, retry after 20s'))).toBe(false)
    expect(isContextLengthError(new Error('Rate limit: too many tokens in your request per minute'))).toBe(false)
  })

  it('still recognises "too many tokens" when it names the prompt or context', () => {
    expect(isContextLengthError(new Error('Too many tokens in the prompt: 210000'))).toBe(true)
    expect(isContextLengthError(new Error('The input has too many tokens for this model'))).toBe(true)
  })
})

describe('compactionWindow', () => {
  it('uses the known window, then one a server named, then the assumed one', async () => {
    const { compactionWindow, ASSUMED_WINDOW_TOKENS } = await import('../compaction')
    expect(compactionWindow(200_000, 100_000)).toBe(200_000)
    expect(compactionWindow(null, 200_000)).toBe(200_000)
    expect(compactionWindow(null, null)).toBe(ASSUMED_WINDOW_TOKENS)
    expect(compactionWindow(0, undefined)).toBe(ASSUMED_WINDOW_TOKENS)
  })
})

describe('compactionTriggerTokens', () => {
  const reserve = (w: number) => Math.min(16384, Math.floor(w / 4)) + Math.max(1024, Math.min(Math.ceil(w * 0.02), Math.floor(w / 4)))

  it('keeps the fixed share for a window the trimmer leaves alone', () => {
    expect(compactionTriggerTokens(128_000, reserve(128_000))).toBe(thresholdTokens(128_000))
    expect(compactionTriggerTokens(200_000, reserve(200_000))).toBe(thresholdTokens(200_000))
    expect(compactionTriggerTokens(128_000)).toBe(thresholdTokens(128_000))
  })

  it('goes under the trimmer for a small window, so compaction gets its chance first', () => {
    for (const w of [4_096, 8_192, 12_000, 32_000, 64_000]) {
      const trigger = compactionTriggerTokens(w, reserve(w))
      expect(trigger).toBeLessThan(thresholdTokens(w))
      // The trimmer drops messages beyond window - reserve; compaction starts before.
      expect(trigger).toBeLessThan(w - reserve(w))
      expect(trigger).toBeGreaterThan(0)
    }
  })

  it('never exceeds the fixed share and has a floor', () => {
    for (let w = 2_000; w <= 400_000; w += 3_333) {
      const t = compactionTriggerTokens(w, reserve(w))
      expect(t).toBeLessThanOrEqual(thresholdTokens(w))
      expect(t).toBeGreaterThanOrEqual(Math.floor(w * 0.1))
    }
  })
})

const bigResult = (id: string, chars: number): UIMessage =>
  ({
    id,
    role: 'assistant',
    parts: [
      {
        type: 'tool-read',
        toolCallId: `call-${id}`,
        input: {},
        state: 'output-available',
        output: 'x'.repeat(chars),
      },
    ],
  }) as unknown as UIMessage

describe('planCompaction splitTurn', () => {
  // An earlier exchange, then one user turn that grows into a long tool loop.
  const loop = (): UIMessage[] => [
    text('u0', 'user', 'earlier'),
    text('a0', 'assistant', 'earlier answer'),
    text('u1', 'user', 'do the long task'),
    ...Array.from({ length: 12 }, (_, i) => bigResult(`w${i}`, 100)),
  ]

  it('by default backs up to the start of the turn, keeping the whole loop', () => {
    const plan = planCompaction(loop(), { keepRecent: 4 })!
    expect(plan.summarize.map((m) => m.id)).toEqual(['u0', 'a0'])
    expect(plan.keep).toHaveLength(13)
  })

  it('cuts inside the turn when asked, so the loop itself can be folded', () => {
    const plan = planCompaction(loop(), { keepRecent: 4, splitTurn: true })!
    expect(plan.keep.map((m) => m.id)).toEqual(['w8', 'w9', 'w10', 'w11'])
    expect(plan.summarize.map((m) => m.id)).toContain('u1')
  })

  it('carries the folded request verbatim when the turn is split', async () => {
    const result = (await compactHistory(loop(), {
      summarize: async () => 'gist',
      keepRecent: 4,
      splitTurn: true,
      reason: 'threshold',
    }))!
    expect(result.latestRequest).toBe('do the long task')
    expect(JSON.stringify(result.messages[0])).toContain('do the long task')
    noSplitPairs(result.messages)
  })
})

describe('clipToolResultsToFit', () => {
  it('leaves a history that fits untouched, as the same objects', () => {
    const messages = [text('u', 'user', 'hi'), bigResult('a', 3000)]
    const out = clipToolResultsToFit(messages, 100_000)
    expect(out.clippedCount).toBe(0)
    expect(out.messages[1]).toBe(messages[1])
  })

  it('shrinks the largest tool result to fit, keeping its head and tail', () => {
    const big = bigResult('a', 200_000)
    const messages = [text('u', 'user', 'hi'), big]
    const out = clipToolResultsToFit(messages, 5_000)
    expect(estimateHistoryTokens(out.messages)).toBeLessThanOrEqual(5_000)
    const part = out.messages[1].parts[0] as { output: string }
    expect(part.output.startsWith('xxxx')).toBe(true)
    expect(part.output.endsWith('xxxx')).toBe(true)
    expect(part.output).toContain('left out to fit the context window')
    // The input message is not modified.
    expect((big.parts[0] as { output: string }).output).toHaveLength(200_000)
  })

  it('clips the biggest first and stops once it fits', () => {
    const messages = [bigResult('small', 4_000), bigResult('huge', 150_000)]
    const out = clipToolResultsToFit(messages, 12_000)
    expect(out.messages[0]).toBe(messages[0])
    expect(out.clippedCount).toBeGreaterThan(0)
  })

  const output = (message: UIMessage) => (message.parts[0] as { output: unknown }).output

  it('shares a little room between results that came back together', () => {
    const messages = Array.from({ length: 6 }, (_, n) => bigResult(`r${n}`, 9_000))
    const out = clipToolResultsToFit(messages, 1_200)
    expect(estimateHistoryTokens(out.messages)).toBeLessThanOrEqual(1_200)
    const kept = out.messages.map((message) => (output(message) as string).length)
    expect(Math.min(...kept)).toBeGreaterThan(400)
    expect(Math.max(...kept)).toBe(Math.min(...kept))
  })

  it('takes no more from a result than it has to, and says how much', () => {
    const [short, long] = [bigResult('short', 1_500), bigResult('long', 12_000)]
    const out = clipToolResultsToFit([short, long], 2_000)
    expect(out.messages[0]).toBe(short)
    expect(estimateHistoryTokens(out.messages)).toBeGreaterThan(1_900)
    const [head, , tail] = (output(out.messages[1]) as string).split('\n')
    const left = 12_000 - head.length - tail.length
    expect(output(out.messages[1])).toContain(`[... ${left.toLocaleString()} chars`)
  })

  // A build or a test run that fails has the most to say.
  it('shortens what a failed call came back with, too', () => {
    const failed = bigResult('log', 0)
    Object.assign(failed.parts[0], { state: 'output-error', output: undefined, errorText: 'e'.repeat(60_000) })
    const out = clipToolResultsToFit([bigResult('small', 1_000), failed], 3_000)
    expect(out.clippedCount).toBe(1)
    expect(estimateHistoryTokens(out.messages)).toBeLessThanOrEqual(3_000)
    const { errorText, state } = out.messages[1].parts[0] as { errorText: string; state: string }
    expect(state).toBe('output-error')
    expect(errorText).toMatch(/^e+\n\[\.\.\. .+ chars of this tool result left out .+\]\ne+$/)
  })

  describe('with a picture', () => {
    const picture = { type: 'image', data: `data:image/png;base64,${'A'.repeat(400_000)}`, name: 'chart.png' }
    const seen = (chars: number) => {
      const message = bigResult('seen', 0)
      ;(message.parts[0] as { output: unknown }).output = [
        { type: 'text', text: 'z'.repeat(chars) },
        picture,
      ]
      return message
    }

    it('shortens the text beside it', () => {
      const messages = [seen(10), bigResult('page', 60_000)]
      const out = clipToolResultsToFit(messages, 4_000)
      expect(out.messages[0]).toBe(messages[0])
      expect(estimateHistoryTokens(out.messages)).toBeLessThanOrEqual(4_000)
    })

    it('names it where there is no room for it', () => {
      const out = clipToolResultsToFit([seen(10)], 600)
      expect(output(out.messages[0])).toBe('zzzzzzzzzz\n[image chart.png]')
    })
  })

  it('gives up cleanly when nothing is left to clip', () => {
    const messages = [text('u', 'user', 'y'.repeat(50_000))]
    const out = clipToolResultsToFit(messages, 100)
    expect(out.clippedCount).toBe(0)
    expect(out.messages).toBe(messages)
  })
})
