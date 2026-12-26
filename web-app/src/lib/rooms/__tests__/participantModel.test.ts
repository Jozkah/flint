import { describe, it, expect, vi } from 'vitest'
import type { LanguageModel } from 'ai'
import { RoomCallError, streamParticipantReply } from '../participantModel'
import { makeProvider, providerLookup } from './helpers'
import type { StreamReplyInput } from '../callError'

const lookup = providerLookup([makeProvider('provider-a', ['model-1'])])

function fakeStream(parts: unknown[], usage: unknown = { inputTokens: 3, outputTokens: 2 }) {
  return vi.fn((_args: Record<string, unknown>) => ({
    fullStream: (async function* () {
      for (const p of parts) yield p
    })(),
    totalUsage: Promise.resolve(usage),
    finishReason: Promise.resolve('stop'),
  }))
}

const input = (over: Partial<StreamReplyInput> = {}): StreamReplyInput => ({
  model: { provider: 'provider-a', id: 'model-1' },
  system: 'SYS',
  messages: [{ role: 'user', content: 'hi' }],
  maxOutputTokens: 77,
  signal: new AbortController().signal,
  onText: () => {},
  ...over,
})

describe('streamParticipantReply', () => {
  it('streams only text deltas, never reasoning, and returns usage', async () => {
    const stream = fakeStream([
      { type: 'reasoning-delta', id: 'r', text: 'SECRET THOUGHTS' },
      { type: 'text-delta', id: 't', text: 'Hel' },
      { type: 'text-delta', id: 't', text: 'lo' },
    ])
    const deltas: string[] = []
    const createModel = vi.fn(async () => ({}) as LanguageModel)
    const res = await streamParticipantReply(input({ onText: (d) => deltas.push(d) }), {
      lookup,
      createModel,
      streamText: stream as never,
    })
    expect(res).toEqual({ text: 'Hello', usage: { inputTokens: 3, outputTokens: 2 }, finishReason: 'stop', reasoning: 'SECRET THOUGHTS' })
    expect(deltas).toEqual(['Hel', 'lo'])
    const args = stream.mock.calls[0][0]
    expect(args).not.toHaveProperty('tools')
    expect(args.maxOutputTokens).toBe(77)
    expect(args.system).toBe('SYS')
    expect(createModel).toHaveBeenCalledWith('model-1', expect.objectContaining({ provider: 'provider-a' }), {})
  })

  /** What a participant wrote in each step of its turn, as `text` and as it was streamed. */
  async function stepped(...steps: string[][]) {
    const parts = steps.flatMap((deltas) => [
      { type: 'start-step' },
      ...deltas.map((text) => ({ type: 'text-delta', id: 't', text })),
      { type: 'tool-call', toolCallId: 'c', toolName: 'read', input: {} },
      { type: 'finish-step' },
    ])
    let live = ''
    const { text } = await streamParticipantReply(input({ onText: (d) => (live += d) }), {
      lookup,
      createModel: async () => ({}) as LanguageModel,
      streamText: fakeStream(parts) as never,
    })
    expect(live).toBe(text)
    return text
  }

  it('starts a paragraph for what a later step wrote', async () => {
    expect(await stepped(['Let me ', 'look.'], ['It is ', 'blue.'])).toBe('Let me look.\n\nIt is blue.')
    expect(await stepped(['Let me look.\n'], ['\n\n', '  It is blue.'], [], ['Done.'])).toBe(
      'Let me look.\n\nIt is blue.\n\nDone.'
    )
    expect(await stepped([], ['It is blue.\n\n'], ['Done.'])).toBe('It is blue.\n\nDone.')
  })

  it("sends the assistant's sampling with the model, under the participant's own reasoning setting", async () => {
    const createModel = vi.fn(async () => ({}) as LanguageModel)
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(input({ sampling: { temperature: 0.15, top_p: 0.5 } }), {
      lookup,
      createModel,
      streamText: stream as never,
    })
    expect(createModel).toHaveBeenCalledWith('model-1', expect.anything(), {
      temperature: 0.15,
      top_p: 0.5,
    })
  })

  it("applies the participant's reasoning: body fields to the model, native options to the stream", async () => {
    const local = providerLookup([
      makeProvider('llamacpp', [{ id: 'qwen', settings: { ctx_len: { controller_props: { value: 40960 } } } as never }]),
      makeProvider('openai', ['gpt-5']),
    ])
    const createModel = vi.fn(async () => ({}) as LanguageModel)
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({
        model: { provider: 'llamacpp', id: 'qwen' },
        reasoning: { mode: 'on', level: 'low' },
        maxOutputTokens: 8192,
      }),
      { lookup: local, createModel, streamText: stream as never }
    )
    // Low = 10% of the 40960-token context.
    expect(createModel).toHaveBeenCalledWith('qwen', expect.anything(), {
      chat_template_kwargs: { enable_thinking: true },
      thinking_budget_tokens: 4096,
    })
    expect(stream.mock.calls[0][0]).not.toHaveProperty('providerOptions')

    const createCloud = vi.fn(async () => ({}) as LanguageModel)
    const cloudStream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({ model: { provider: 'openai', id: 'gpt-5' }, reasoning: { level: 'high' } }),
      { lookup: local, createModel: createCloud, streamText: cloudStream as never }
    )
    expect(createCloud).toHaveBeenCalledWith('gpt-5', expect.anything(), {})
    expect(cloudStream.mock.calls[0][0].providerOptions).toEqual({
      openai: { reasoningEffort: 'high', reasoningSummary: 'auto' },
    })
  })

  it('reports a missing provider as unavailable', async () => {
    await expect(
      streamParticipantReply(input({ model: { provider: 'gone', id: 'x' } }), { lookup })
    ).rejects.toMatchObject({ kind: 'unavailable', code: 'provider-missing' })
  })

  it('classifies model creation failure as load-failed', async () => {
    const err = await streamParticipantReply(input(), {
      lookup,
      createModel: async () => {
        throw new Error('llama-server exited')
      },
    }).catch((e) => e)
    expect(err).toBeInstanceOf(RoomCallError)
    expect(err).toMatchObject({ kind: 'load-failed', message: 'llama-server exited' })
  })

  it('races model load against abort', async () => {
    const ac = new AbortController()
    const p = streamParticipantReply(input({ signal: ac.signal }), {
      lookup,
      createModel: () => new Promise<LanguageModel>(() => {}),
    })
    ac.abort()
    await expect(p).rejects.toMatchObject({ kind: 'aborted' })
  })

  it('classifies stream errors: transient status and context overflow', async () => {
    const createModel = async () => ({}) as LanguageModel
    const server = Object.assign(new Error('Service unavailable'), { statusCode: 503 })
    await expect(
      streamParticipantReply(input(), { lookup, createModel, streamText: fakeStream([{ type: 'error', error: server }]) as never })
    ).rejects.toMatchObject({ kind: 'provider', code: 'transient:503' })
    const overflow = Object.assign(new Error("This model's maximum context length is 4096 tokens"), { statusCode: 400 })
    await expect(
      streamParticipantReply(input(), { lookup, createModel, streamText: fakeStream([{ type: 'error', error: overflow }]) as never })
    ).rejects.toMatchObject({ kind: 'overflow' })
  })
})

describe('usage of a turn with several model calls', () => {
  it('charges the conversation once (the widest call), not once per call', async () => {
    const stream = vi.fn(() => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 't', text: 'done' }
      })(),
      totalUsage: Promise.resolve({ inputTokens: 90_000, outputTokens: 500 }),
      steps: Promise.resolve([
        { usage: { inputTokens: 20_000 } },
        { usage: { inputTokens: 30_000 } },
        { usage: { inputTokens: 40_000 } },
      ]),
      finishReason: Promise.resolve('stop'),
    }))
    const res = await streamParticipantReply(input(), {
      lookup,
      createModel: async () => ({}) as LanguageModel,
      streamText: stream as never,
    })
    expect(res.usage).toEqual({ inputTokens: 40_000, outputTokens: 500 })
  })

  it('keeps the total when the calls report nothing, or there was only one', async () => {
    const stream = vi.fn(() => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 't', text: 'ok' }
      })(),
      totalUsage: Promise.resolve({ inputTokens: 1_000, outputTokens: 10 }),
      steps: Promise.resolve([{ usage: { inputTokens: 1_000 } }]),
      finishReason: Promise.resolve('stop'),
    }))
    const res = await streamParticipantReply(input(), {
      lookup,
      createModel: async () => ({}) as LanguageModel,
      streamText: stream as never,
    })
    expect(res.usage).toEqual({ inputTokens: 1_000, outputTokens: 10 })
  })
})

describe('stream activity', () => {
  it('ticks for text, reasoning and tool-call arguments, so tool-only turns can be timed', async () => {
    const stream = fakeStream([
      { type: 'reasoning-delta', id: 'r', text: 'hm' },
      { type: 'tool-input-delta', id: 'c', delta: '{"a"' },
      { type: 'text-delta', id: 't', text: 'x' },
      { type: 'tool-result', toolCallId: 'c' },
    ])
    const onStreamActivity = vi.fn()
    await streamParticipantReply(input({ onStreamActivity }), {
      lookup,
      createModel: async () => ({}) as LanguageModel,
      streamText: stream as never,
    })
    expect(onStreamActivity).toHaveBeenCalledTimes(3)
    // With how much it was, for the speed of the reply.
    expect(onStreamActivity.mock.calls.map(([chars]) => chars)).toEqual([2, 4, 1])
  })
})

describe('the last tool step', () => {
  it('turns tools off and asks for a written reply, so a busy turn still ends with text', async () => {
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({ toolContext: { roomId: 'r', folder: '/w', extraFolders: [], access: 'edit' } as never }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: stream as never }
    )
    const args = stream.mock.calls[0][0] as {
      prepareStep?: (o: { stepNumber: number }) => { toolChoice?: string; system?: string } | undefined
    }
    expect(args.prepareStep?.({ stepNumber: 2 })).toBeUndefined()
    const last = args.prepareStep?.({ stepNumber: 7 })
    expect(last?.toolChoice).toBe('none')
    expect(last?.system).toContain('SYS')
    expect(last?.system).toContain('used all your tool steps')
  })
})

describe('keeping a tool loop inside the window', () => {
  const toolResult = (id: string, chars: number) => ({
    role: 'tool',
    content: [
      { type: 'tool-result', toolCallId: id, toolName: 'read', output: { type: 'text', value: `${id}:`.padEnd(chars, 'x') } },
    ],
  })
  const loopMessages = (...sizes: number[]) => [
    { role: 'user', content: 'start' },
    ...sizes.flatMap((n, i) => [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'read', input: {} }] },
      toolResult(`c${i}`, n),
    ]),
  ]
  const prepare = async (contextBudget: { window: number } | undefined) => {
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({
        contextBudget,
        toolContext: { roomId: 'r', folder: '/w', extraFolders: [], access: 'edit' } as never,
      }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: stream as never }
    )
    return (stream.mock.calls[0][0] as { prepareStep: (o: unknown) => Record<string, unknown> | undefined }).prepareStep
  }

  it('clears old tool output before a step that would not fit', async () => {
    const step = await prepare({ window: 8000 })
    const messages = loopMessages(17_500, 17_500, 17_500)
    const out = step({ stepNumber: 3, messages, steps: [] })
    const sent = (out?.messages ?? []) as Array<{ content: unknown }>
    expect(sent).toHaveLength(messages.length)
    expect(JSON.stringify(sent[2].content)).toContain('Earlier tool output cleared')
    expect(JSON.stringify(sent[6].content)).not.toContain('Earlier tool output cleared')
  })

  it('turns tools off and asks for a reply when no room is left', async () => {
    const step = await prepare({ window: 3000 })
    const out = step({ stepNumber: 2, messages: loopMessages(30_000, 30_000), steps: [] })
    expect(out?.toolChoice).toBe('none')
    expect(String(out?.system)).toContain('no room left for more tool output')
  })

  it('does nothing while the request fits, or without a window', async () => {
    const small = await prepare({ window: 32_000 })
    expect(small({ stepNumber: 2, messages: loopMessages(500, 500), steps: [] })).toBeUndefined()
    const none = await prepare(undefined)
    expect(none({ stepNumber: 2, messages: loopMessages(90_000), steps: [] })).toBeUndefined()
  })

  it('still ends on the last step, with the step-limit notice', async () => {
    const step = await prepare({ window: 32_000 })
    const out = step({ stepNumber: 7, messages: loopMessages(500), steps: [] })
    expect(out?.toolChoice).toBe('none')
    expect(String(out?.system)).toContain('used all your tool steps')
  })
})

describe('post-tool-batch report from a room turn', () => {
  const lookupA = providerLookup([makeProvider('provider-a', ['model-1'])])
  const toolInput = () =>
    input({ toolContext: { roomId: 'room-1', folder: null, extraFolders: [], access: 'read' } as never })
  const run = async (
    steps: Array<Array<{ toolName: string }>>,
    notifyBatch: (id: string, names: string[]) => void
  ) => {
    const stream = vi.fn((args: Record<string, unknown>) => ({
      fullStream: (async function* () {
        for (const calls of steps) {
          ;(args.onStepFinish as (s: unknown) => void)({ toolCalls: calls })
        }
        yield { type: 'text-delta', id: 't', text: 'ok' }
      })(),
      totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
      finishReason: Promise.resolve('stop'),
    }))
    return streamParticipantReply(toolInput(), {
      lookup: lookupA,
      createModel: vi.fn(async () => ({}) as LanguageModel),
      streamText: stream as never,
      notifyBatch,
    })
  }

  it('reports each step that ran tools, once, with the room id and names in order', async () => {
    const notifyBatch = vi.fn()
    await run([[{ toolName: 'ls' }, { toolName: 'read' }], [{ toolName: 'grep' }]], notifyBatch)
    expect(notifyBatch.mock.calls).toEqual([
      ['room-1', ['ls', 'read']],
      ['room-1', ['grep']],
    ])
  })

  it('says nothing for a step with no tool calls, or when the room has no tools', async () => {
    const notifyBatch = vi.fn()
    await run([[]], notifyBatch)
    expect(notifyBatch).not.toHaveBeenCalled()
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'plain' }])
    await streamParticipantReply(input(), {
      lookup: lookupA,
      createModel: vi.fn(async () => ({}) as LanguageModel),
      streamText: stream as never,
      notifyBatch,
    })
    expect(stream.mock.calls[0][0]).not.toHaveProperty('onStepFinish')
  })

  it('a throwing observer does not fail the turn', async () => {
    const res = await run([[{ toolName: 'ls' }]], () => {
      throw new Error('hook blew up')
    })
    expect(res.text).toBe('ok')
  })
})

describe('room tool budget and picker', () => {
  it("ends the tool loop at the room's step budget", async () => {
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({
        toolContext: { roomId: 'r', folder: '/w', extraFolders: [], access: 'full', budget: { maxSteps: 3 } } as never,
      }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: stream as never }
    )
    const args = stream.mock.calls[0][0] as {
      prepareStep?: (o: { stepNumber: number }) => { toolChoice?: string } | undefined
    }
    expect(args.prepareStep?.({ stepNumber: 1 })).toBeUndefined()
    expect(args.prepareStep?.({ stepNumber: 2 })?.toolChoice).toBe('none')
  })

  // A compare room downgrades a writer to read for the turn. That narrows its
  // tools, not its steps: it used to fall to read's 8 steps from full's 30 and
  // hit "This turn reached its step budget." on routine work.
  it("sizes the default step budget from the participant's own access, not the compare downgrade", async () => {
    const stream = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({
        toolContext: { roomId: 'r', folder: '/w', extraFolders: [], access: 'read', budgetAccess: 'full' } as never,
      }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: stream as never }
    )
    const args = stream.mock.calls[0][0] as {
      prepareStep?: (o: { stepNumber: number }) => { toolChoice?: string } | undefined
    }
    expect(args.prepareStep?.({ stepNumber: 7 })).toBeUndefined()
    expect(args.prepareStep?.({ stepNumber: 28 })).toBeUndefined()
    expect(args.prepareStep?.({ stepNumber: 29 })?.toolChoice).toBe('none')
  })

  it('leaves out the tools the user switched off', async () => {
    const on = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({ toolContext: { roomId: 'r', folder: null, extraFolders: [], access: 'read' } as never }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: on as never }
    )
    expect(Object.keys((on.mock.calls[0][0] as { tools: object }).tools)).toContain('skill_read')
    const off = fakeStream([{ type: 'text-delta', id: 't', text: 'ok' }])
    await streamParticipantReply(
      input({
        toolContext: { roomId: 'r', folder: null, extraFolders: [], access: 'read', disabledTools: ['skill_read'] } as never,
      }),
      { lookup, createModel: async () => ({}) as LanguageModel, streamText: off as never }
    )
    const tools = (off.mock.calls[0][0] as { tools?: object }).tools
    expect(Object.keys(tools ?? {})).not.toContain('skill_read')
  })
})
