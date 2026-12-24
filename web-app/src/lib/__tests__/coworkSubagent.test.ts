import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Tool } from 'ai'

const { streamText, convertToModelMessages } = vi.hoisted(() => ({
  streamText: vi.fn(),
  convertToModelMessages: vi.fn(async (m: unknown) => m),
}))
vi.mock('ai', async (orig) => ({
  ...(await orig<typeof import('ai')>()),
  streamText,
  convertToModelMessages,
}))

import {
  intersectAllowedTools,
  parseSubagentRequest,
  parentToolNames,
  resolveSubagent,
  runSubagent,
  subagentTools,
  capSubagentOutput,
  MAX_PARALLEL_SUBAGENTS,
  MAX_SUBAGENT_RESULT_CHARS,
  SUBAGENT_RESULT_HEAD_CHARS,
  SUBAGENT_RESULT_TAIL_CHARS,
  __testing,
} from '../coworkSubagent'
import type { StreamEvent } from '@/hooks/useCoworkRun'
import { MAX_SUBAGENT_STEPS } from '../coworkBudget'

const tools = (...names: string[]): Record<string, Tool> =>
  Object.fromEntries(names.map((n) => [n, {} as Tool]))

const definition = (over = {}) => ({
  name: 'researcher',
  description: 'reads things',
  system_prompt: 'You research.',
  allowed_tools: null as string[] | null,
  model: null as string | null,
  ...over,
})

describe('parseSubagentRequest', () => {
  it('requires a name and a description', () => {
    expect(parseSubagentRequest({})).toContain('subagent_name')
    // The child cannot see the parent's conversation, so an empty brief is a
    // guaranteed-useless run rather than a recoverable one.
    expect(parseSubagentRequest({ subagent_name: 'x' })).toContain(
      'description'
    )
  })

  it('keeps an inline prompt and allowlist', () => {
    const req = parseSubagentRequest({
      subagent_name: 'oneoff',
      description: 'do it',
      system_prompt: 'You are terse.',
      allowed_tools: ['read', 42, 'grep'],
    })
    expect(req).toEqual({
      subagent_name: 'oneoff',
      description: 'do it',
      system_prompt: 'You are terse.',
      allowed_tools: ['read', 'grep'],
    })
  })

  it('drops a blank inline prompt rather than running an empty role', () => {
    const req = parseSubagentRequest({
      subagent_name: 'x',
      description: 'd',
      system_prompt: '   ',
    })
    expect(req).not.toHaveProperty('system_prompt')
  })
})

describe('intersectAllowedTools', () => {
  const parent = ['read', 'grep', 'write', 'skill_list', 'skill_read']

  it('inherits the parent set when neither side narrows', () => {
    expect(intersectAllowedTools(null, null, parent)).toEqual({ tools: null })
  })

  it('narrows to the definition, dropping what the parent lacks', () => {
    // The definition's author cannot know the parent's mode, so a tool the
    // parent lacks is dropped rather than raised as an error.
    const out = intersectAllowedTools(['read', 'bash'], null, parent)
    expect(out).toEqual({ tools: ['read', 'skill_list', 'skill_read'] })
  })

  it('refuses a request outside the definition', () => {
    expect(
      intersectAllowedTools(['read'], ['write'], parent)
    ).toEqual({
      error: expect.stringContaining("outside the subagent definition's"),
    })
  })

  it('refuses a request the parent cannot call', () => {
    // This is what makes plan mode and a withheld `bash` propagate: the parent's
    // advertised set is the ceiling.
    expect(intersectAllowedTools(null, ['bash'], parent)).toEqual({
      error: expect.stringContaining('not available to this run'),
    })
  })

  it('never widens past the parent', () => {
    const out = intersectAllowedTools(null, ['read'], parent)
    expect(out).toEqual({ tools: ['read', 'skill_list', 'skill_read'] })
  })

  it('always grants the read-side skill tools', () => {
    // Ported from `SUBAGENT_SKILL_TOOLS`: a Claude-style `tools:` list never
    // names them, so a narrowed set must not strip them.
    const out = intersectAllowedTools(['read'], null, parent)
    expect(out).toEqual({ tools: ['read', ...__testing.SUBAGENT_SKILL_TOOLS] })
  })

  it('does not grant skill tools the parent itself lacks', () => {
    expect(intersectAllowedTools(['read'], null, ['read'])).toEqual({
      tools: ['read'],
    })
  })
})

describe('resolveSubagent', () => {
  const parent = ['read', 'grep', 'skill_list', 'skill_read']

  it('uses a saved definition', () => {
    const out = resolveSubagent(
      { subagent_name: 'researcher', description: 'go' },
      [definition({ allowed_tools: ['read'], model: 'm-1' })],
      parent
    )
    expect(out).toEqual({
      name: 'researcher',
      systemPrompt: 'You research.',
      allowedTools: ['read', 'skill_list', 'skill_read'],
      model: 'm-1',
    })
  })

  it('runs a one-off from an inline prompt', () => {
    const out = resolveSubagent(
      {
        subagent_name: 'oneoff',
        description: 'go',
        system_prompt: 'You are terse.',
        allowed_tools: ['read'],
      },
      [],
      parent
    )
    expect(out).toEqual({
      name: 'oneoff',
      systemPrompt: 'You are terse.',
      allowedTools: ['read', 'skill_list', 'skill_read'],
      model: null,
    })
  })

  it('errors on an unknown name with no inline prompt', () => {
    const out = resolveSubagent(
      { subagent_name: 'ghost', description: 'go' },
      [],
      parent
    )
    expect(out).toEqual({
      error: expect.stringContaining("unknown subagent 'ghost'"),
    })
  })

  it('lets a call site narrow a saved definition', () => {
    const out = resolveSubagent(
      {
        subagent_name: 'researcher',
        description: 'go',
        allowed_tools: ['read'],
      },
      [definition({ allowed_tools: ['read', 'grep'] })],
      parent
    )
    expect(out).toMatchObject({
      allowedTools: ['read', 'skill_list', 'skill_read'],
    })
  })
})

describe('subagentTools', () => {
  it('withholds the parent-only tools whatever the allowlist says', () => {
    // `task` is the depth cap; `ask` and `todo` belong to the parent's
    // conversation, which no child is attached to.
    const out = subagentTools(
      tools('read', 'task', 'ask', 'todo'),
      ['read', 'task', 'ask', 'todo']
    )
    expect(Object.keys(out)).toEqual(['read'])
  })

  it('narrows to the allowlist', () => {
    const out = subagentTools(tools('read', 'grep', 'write'), ['read'])
    expect(Object.keys(out)).toEqual(['read'])
  })

  it('inherits everything offerable when the allowlist is null', () => {
    const out = subagentTools(tools('read', 'grep', 'task'), null)
    expect(Object.keys(out)).toEqual(['read', 'grep'])
  })
})

describe('parentToolNames', () => {
  it('excludes what a child can never be granted', () => {
    expect(parentToolNames(tools('read', 'task', 'ask', 'todo'))).toEqual([
      'read',
    ])
  })
})

describe('Semaphore', () => {
  it('runs up to the cap at once and queues the rest in order', async () => {
    const s = new __testing.Semaphore(2)
    const a = await s.acquire()
    await s.acquire()
    expect(s.waiting).toBe(0)
    expect(s.available).toBe(0)

    const order: number[] = []
    const third = s.acquire().then((r) => {
      order.push(3)
      return r
    })
    const fourth = s.acquire().then((r) => {
      order.push(4)
      return r
    })
    expect(s.waiting).toBe(2)

    a()
    ;(await third)()
    ;(await fourth)()
    // FIFO, so the queue position reported to the UI is the one it gets.
    expect(order).toEqual([3, 4])
  })
})

// A `finish` chunk carrying usage, matching what `toUIMessageStream` emits.
const chunkStream = (chunks: unknown[]) =>
  new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk)
      c.close()
    },
  })

const textStep = (text: string, usage = 12) => [
  { type: 'text-delta', delta: text },
  { type: 'finish', messageMetadata: { usage: { totalTokens: usage } } },
]

const toolStep = (id: string, name: string, input: unknown) => [
  { type: 'tool-input-start', toolCallId: id, toolName: name },
  { type: 'tool-input-available', toolCallId: id, toolName: name, input },
  { type: 'finish', messageMetadata: { usage: { totalTokens: 5 } } },
]

function mockSteps(steps: unknown[][]) {
  let i = 0
  streamText.mockImplementation(() => ({
    toUIMessageStream: () => chunkStream(steps[i++] ?? []),
  }))
}

const baseOpts = (over = {}) => ({
  resolved: {
    name: 'researcher',
    systemPrompt: 'You research.',
    allowedTools: null,
    model: null,
  },
  description: 'find the config',
  model: 'model-instance' as never,
  parentTools: tools('read', 'task', 'ask'),
  system: {
    workspacePath: '/ws/s1',
    readOnlyFolder: null,
    bashAvailable: false,
  },
  dispatch: vi.fn(async () => ({ output: 'ok' })),
  signal: new AbortController().signal,
  events: {
    onQueued: vi.fn(),
    onStart: vi.fn(),
    onInner: vi.fn(),
    onEnd: vi.fn(),
  },
  ...over,
})

describe('runSubagent', () => {
  beforeEach(() => {
    streamText.mockReset()
    convertToModelMessages.mockClear()
  })

  it("reports each tool turn of the child, observe-only, so the session's batch hooks hear it", async () => {
    mockSteps([toolStep('c1', 'read', { path: 'a' }), textStep('done')])
    const onBatchFinished = vi.fn(() => {
      throw new Error('a hook problem never reaches the child')
    })
    const out = await runSubagent(baseOpts({ onBatchFinished }))
    expect(onBatchFinished).toHaveBeenCalledTimes(1)
    expect(onBatchFinished).toHaveBeenCalledWith(['read'])
    expect(out.output).toBe('done')
    expect(out.isError).toBeFalsy()
  })

  it('returns the final text as the task output', async () => {
    mockSteps([textStep('the config is at /etc/x')])
    const opts = baseOpts()
    const out = await runSubagent(opts)
    expect(out.output).toBe('the config is at /etc/x')
    expect(out.isError).toBeFalsy()
    expect(opts.events.onStart).toHaveBeenCalled()
    expect(opts.events.onEnd).toHaveBeenCalledWith(
      expect.objectContaining({ total_tokens: 12 })
    )
  })

  it("hands the child's cache breakdown to its task record", async () => {
    mockSteps([
      [
        { type: 'text-delta', delta: 'found it' },
        {
          type: 'finish',
          messageMetadata: {
            usage: {
              inputTokens: 900,
              outputTokens: 40,
              totalTokens: 940,
              cachedInputTokens: 800,
              uncachedInputTokens: 100,
              cacheSource: 'openai-chat',
            },
          },
        },
      ],
    ])
    const opts = baseOpts()
    const out = await runSubagent(opts)
    const expected = {
      prompt_tokens: 900,
      completion_tokens: 40,
      total_tokens: 940,
      cached_prompt_tokens: 800,
      uncached_prompt_tokens: 100,
      cache_source: 'openai-chat',
    }
    expect(opts.events.onEnd).toHaveBeenCalledWith(expected)
    expect(out.usage).toEqual(expected)
  })

  it('reports a child whose provider sent no cache data with no cache fields', async () => {
    mockSteps([textStep('done', 30)])
    const opts = baseOpts()
    const out = await runSubagent(opts)
    expect(out.usage).not.toHaveProperty('cached_prompt_tokens')
    expect(out.usage).not.toHaveProperty('uncached_prompt_tokens')
  })

  it("sends the parent's reasoning providerOptions with each child step", async () => {
    mockSteps([textStep('done')])
    const providerOptions = { openai: { reasoningEffort: 'high', reasoningSummary: 'auto' } }
    await runSubagent(baseOpts({ providerOptions }))
    expect(streamText).toHaveBeenCalledWith(expect.objectContaining({ providerOptions }))
    streamText.mockReset()
    mockSteps([textStep('done')])
    await runSubagent(baseOpts())
    expect(streamText.mock.calls[0][0]).not.toHaveProperty('providerOptions')
  })

  it('reuses the parent model instance rather than creating one', async () => {
    mockSteps([textStep('done')])
    await runSubagent(baseOpts())
    expect(streamText).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'model-instance' })
    )
  })

  it('never advertises the parent-only tools to the child', async () => {
    mockSteps([textStep('done')])
    await runSubagent(baseOpts())
    const passed = streamText.mock.calls[0][0].tools as Record<string, Tool>
    expect(Object.keys(passed)).toEqual(['read'])
  })

  it('starts from a fresh history: only the description', async () => {
    mockSteps([textStep('done')])
    await runSubagent(baseOpts())
    const sent = streamText.mock.calls[0][0].messages as Array<{
      role: string
      parts: Array<{ text: string }>
    }>
    expect(sent).toHaveLength(1)
    expect(sent[0].role).toBe('user')
    expect(sent[0].parts[0].text).toBe('find the config')
  })

  it('puts the sandbox path in the child system prompt', async () => {
    mockSteps([textStep('done')])
    await runSubagent(baseOpts())
    const system = streamText.mock.calls[0][0].system as string
    // A child cannot guess the sandbox path, and the Rust override would have
    // replaced the workspace block wholesale.
    expect(system).toContain('You research.')
    expect(system).toContain('/ws/s1')
    expect(system).toContain('cannot dispatch')
  })

  it('appends the chosen assistant and profile to the system prompt without touching its tools', async () => {
    mockSteps([textStep('done')])
    await runSubagent(
      baseOpts({
        extraSystem: ['Assistant profile for this task (behaviour only):\nBe terse.\nThis shapes how you work only.'],
        // Text that tries to grant a tool must change nothing.
        resolved: { name: 'researcher', systemPrompt: 'You research.', allowedTools: ['read'], model: null },
      })
    )
    const call = streamText.mock.calls[0][0]
    expect(call.system).toContain('You research.')
    expect(call.system).toContain('Be terse.')
    expect(call.system.indexOf('You research.')).toBeLessThan(call.system.indexOf('Be terse.'))
    expect(Object.keys(call.tools as Record<string, Tool>)).toEqual(['read'])
  })

  it('reports the child transcript as inner stream events', async () => {
    mockSteps([toolStep('c1', 'read', { path: 'a' }), textStep('found it')])
    const opts = baseOpts()
    await runSubagent(opts)
    const kinds = (opts.events.onInner.mock.calls as [StreamEvent][]).map(
      ([e]) => e.type
    )
    // `applyInnerToTurns` consumes exactly these, unchanged from the Rust shape.
    expect(kinds).toContain('tool_call_started')
    expect(kinds).toContain('tool_call')
    expect(kinds).toContain('tool_result')
    expect(kinds).toContain('token')
  })

  it('dispatches the child tool calls', async () => {
    mockSteps([toolStep('c1', 'read', { path: 'a' }), textStep('done')])
    const opts = baseOpts()
    await runSubagent(opts)
    expect(opts.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'read' }),
      expect.anything()
    )
  })

  it('reports a step cap as an error, keeping the partial output', async () => {
    mockSteps(
      Array.from({ length: 4 }, (_, i) =>
        toolStep(`c${i}`, 'read', { path: 'a' })
      )
    )
    const out = await runSubagent(baseOpts({ maxSteps: 2 }))
    // The parent can finish the errand itself, but not if it believes the child
    // answered in full.
    expect(out.isError).toBe(true)
    expect(out.output).toContain('2-step budget')
  })

  it("stops a child at its definition's max_turns and says so, keeping the history to resume", async () => {
    mockSteps(
      Array.from({ length: 4 }, (_, i) => toolStep(`c${i}`, 'read', { path: 'a' }))
    )
    const opts = baseOpts()
    const out = await runSubagent({
      ...opts,
      resolved: { ...opts.resolved, maxTurns: 2 },
    })
    expect(out.isError).toBe(true)
    expect(out.output).toContain('turn limit (max_turns 2)')
    expect(out.stoppedAtLimit).toBe(true)
    expect(out.messages).toBeDefined()
  })

  it("takes the tighter of the surface's budget and max_turns", async () => {
    mockSteps(
      Array.from({ length: 4 }, (_, i) => toolStep(`c${i}`, 'read', { path: 'a' }))
    )
    const opts = baseOpts({ maxSteps: 1 })
    const out = await runSubagent({
      ...opts,
      resolved: { ...opts.resolved, maxTurns: 3 },
    })
    expect(out.output).toContain('1-step budget')
  })

  it('has no step cap of its own by default', async () => {
    // Only the context window limits a run, so a long errand is not cut off
    // at a fixed number of steps.
    mockSteps([
      ...Array.from({ length: 40 }, (_, i) =>
        toolStep(`c${i}`, 'read', { path: `a${i}` })
      ),
      textStep('done'),
    ])
    const out = await runSubagent(baseOpts())
    expect(out.output).not.toContain('step budget')
  })

  it('stops a child that spends past the token limit it was given', async () => {
    // Each request reports a larger total, as a growing context does.
    mockSteps(
      Array.from({ length: 6 }, (_, i) => [
        { type: 'tool-input-start', toolCallId: `c${i}`, toolName: 'read' },
        { type: 'tool-input-available', toolCallId: `c${i}`, toolName: 'read', input: { path: `p${i}` } },
        { type: 'finish', messageMetadata: { usage: { totalTokens: (i + 1) * 5 } } },
      ])
    )
    const out = await runSubagent(baseOpts({ tokenLimit: 8 }))
    expect(out.isError).toBe(true)
    expect(out.output).toContain('token budget')
  })

  it('returns cleanly when already aborted', async () => {
    mockSteps([textStep('never')])
    const controller = new AbortController()
    controller.abort()
    const opts = baseOpts({ signal: controller.signal })
    const out = await runSubagent(opts)
    expect(out.isError).toBe(true)
    expect(streamText).not.toHaveBeenCalled()
    // Still closed out, so a caller that opened a lane on `onQueued` does not
    // leave a spinner running.
    expect(opts.events.onEnd).toHaveBeenCalled()
  })

  it('surfaces a stream error as the task result', async () => {
    streamText.mockImplementation(() => ({
      toUIMessageStream: () =>
        chunkStream([{ type: 'error', errorText: 'context overflow' }]),
    }))
    const out = await runSubagent(baseOpts())
    expect(out).toMatchObject({ output: 'context overflow', isError: true })
  })

  describe('result cap', () => {
    it('hands a short answer back untouched', async () => {
      const text = 'x'.repeat(MAX_SUBAGENT_RESULT_CHARS)
      mockSteps([textStep(text)])
      const out = await runSubagent(baseOpts())
      expect(out.output).toBe(text)
    })

    it('cuts the middle of a long answer, keeping head and tail', async () => {
      const text = `HEAD-${'a'.repeat(30_000)}-MIDDLE-${'b'.repeat(30_000)}-TAIL`
      mockSteps([textStep(text)])
      const out = await runSubagent(baseOpts())
      expect(out.isError).toBeFalsy()
      expect(out.output.startsWith('HEAD-')).toBe(true)
      expect(out.output.endsWith('-TAIL')).toBe(true)
      expect(out.output).toContain('characters omitted from the middle')
      expect(out.output.length).toBeLessThan(
        SUBAGENT_RESULT_HEAD_CHARS + SUBAGENT_RESULT_TAIL_CHARS + 400
      )
      expect(out.output).not.toContain('-MIDDLE-')
    })

    it('says how much was dropped and does not promise a file', () => {
      const text = 'y'.repeat(MAX_SUBAGENT_RESULT_CHARS + 1000)
      const dropped =
        text.length - SUBAGENT_RESULT_HEAD_CHARS - SUBAGENT_RESULT_TAIL_CHARS
      const out = capSubagentOutput(text)
      expect(out).toContain(`${dropped} characters omitted`)
      expect(out).not.toMatch(/saved at|\.md/)
    })

    it('flags a shortened answer and a step-budget stop for the Tasks panel', async () => {
      mockSteps([textStep('y'.repeat(MAX_SUBAGENT_RESULT_CHARS + 10))])
      const long = await runSubagent(baseOpts())
      expect(long.capped).toBe(true)
      expect(long.stoppedAtLimit).toBeUndefined()

      streamText.mockReset()
      mockSteps([textStep('short')])
      const short = await runSubagent(baseOpts())
      expect(short.capped).toBeUndefined()

      streamText.mockReset()
      mockSteps(
        Array.from({ length: 4 }, (_, i) =>
          toolStep(`c${i}`, 'read', { path: `p${i}` })
        )
      )
      const stopped = await runSubagent(baseOpts({ maxSteps: 2 }))
      expect(stopped.stoppedAtLimit).toBe(true)
      expect(stopped.isError).toBe(true)
    })

    it('never splits a surrogate pair', () => {
      const text = '😀'.repeat(MAX_SUBAGENT_RESULT_CHARS + 2000)
      const out = capSubagentOutput(text)
      // A lone surrogate would decode to U+FFFD when encoded.
      expect(new TextDecoder().decode(new TextEncoder().encode(out))).toBe(out)
    })

    it("also caps the last output quoted when a child hits its step budget", async () => {
      const long = 'z'.repeat(40_000)
      mockSteps([
        [
          { type: 'text-delta', delta: long },
          ...toolStep('c1', 'read', { path: 'a' }),
        ],
        toolStep('c2', 'read', { path: 'b' }),
      ])
      const out = await runSubagent(baseOpts({ maxSteps: 1 }))
      expect(out.isError).toBe(true)
      expect(out.output).toContain('characters omitted')
      expect(out.output.length).toBeLessThan(20_000)
    })
  })

  describe('a reply the output limit ended', () => {
    // Built through the step's own `messageMetadata`, so what the child reports
    // about the finish is what is tested.
    const endingWith = (steps: { text?: string; finishReason: string }[]) => {
      let i = 0
      streamText.mockImplementation(() => ({
        toUIMessageStream: (o: { messageMetadata: (e: { part: unknown }) => unknown }) => {
          const { text, finishReason } = steps[i++]
          const part = { type: 'finish', finishReason, rawFinishReason: finishReason, totalUsage: {} }
          return chunkStream([
            ...(text ? [{ type: 'text-delta', delta: text }] : []),
            { type: 'finish', messageMetadata: o.messageMetadata({ part }) },
          ])
        },
      }))
    }
    const lastSent = (call: number) =>
      JSON.stringify((streamText.mock.calls[call][0].messages as unknown[]).at(-1))

    it('is continued, and the parent gets both halves', async () => {
      endingWith([
        { text: 'The bug is in', finishReason: 'length' },
        { text: 'hv.cpp, line 40.', finishReason: 'stop' },
      ])
      const out = await runSubagent(baseOpts())
      expect(streamText).toHaveBeenCalledTimes(2)
      expect(lastSent(1)).toContain('Your last message was cut off')
      expect(out.output).toBe('The bug is in hv.cpp, line 40.')
    })

    it('is not passed off as a finished report when the child never answers', async () => {
      endingWith([
        { text: 'One last check, then I will return the review', finishReason: 'length' },
        { finishReason: 'length' },
        { finishReason: 'length' },
        { finishReason: 'length' },
      ])
      const out = await runSubagent(baseOpts())
      expect(out.isError).toBe(true)
      expect(out.output).toContain('no answer')
      expect(out.output).toContain('output limit')
      expect(out.output).toContain('One last check')
      // Kept, so the parent can still ask it to finish.
      expect(out.messages?.length).toBeGreaterThan(0)
    })

    it('does not blame the limit when the replies were just empty', async () => {
      endingWith([{ finishReason: 'stop' }, { finishReason: 'stop' }, { finishReason: 'stop' }])
      const out = await runSubagent(baseOpts())
      expect(out.isError).toBe(true)
      expect(out.output).toContain('no answer')
      expect(out.output).not.toContain('output limit')
    })

    it('does not matter once the child answers', async () => {
      endingWith([{ finishReason: 'length' }, { text: 'Done.', finishReason: 'stop' }])
      const out = await runSubagent(baseOpts())
      expect(out.output).toBe('Done.')
      expect(out.isError).toBeFalsy()
    })
  })

  it('says so when the child produced no answer', async () => {
    mockSteps([[{ type: 'finish', messageMetadata: {} }]])
    const out = await runSubagent(baseOpts())
    expect(out.output).toContain('no answer')
  })

  const cutOff = (text: string) => [
    { type: 'text-delta', delta: text },
    { type: 'finish', messageMetadata: { finishReason: 'length' } },
  ]

  // The model says the word again that it was cut off in.
  it('puts an answer together that the reply limit cut in pieces', async () => {
    mockSteps([cutOff('It is printed with pri'), textStep('print(x).')])
    const opts = baseOpts()
    const out = await runSubagent(opts)
    expect(out.isError).toBeFalsy()
    expect(out.output).toBe('It is printed with print(x).')
    const shown = opts.events.onInner.mock.calls.map(([event]) => (event.type === 'token' ? event.text : ''))
    expect(shown.join('')).toBe(out.output)
  })

  it('says that the answer is not whole when the reply limit kept cutting it off', async () => {
    mockSteps(['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'].map((n) => cutOff(`${n} is done. `)))
    const out = await runSubagent(baseOpts())
    expect(out.isError).toBe(true)
    expect(out.output).toMatch(/not complete.*reply limit/)
    expect(out.output).toContain('One is done.')
    expect(out.output).toContain('Eight is done.')
  })

  it('does not pass for an answer what the child said before it fell silent', async () => {
    mockSteps([[{ type: 'text-delta', delta: 'I will look.' }, ...toolStep('c1', 'read', { path: 'a' })]])
    const out = await runSubagent(baseOpts())
    expect(out.isError).toBe(true)
    expect(out.output).toMatch(/gave no answer.*I will look\./s)
  })

  it('defaults to eight concurrent children', () => {
    expect(MAX_PARALLEL_SUBAGENTS).toBe(8)
  })

  it('queues the child past the cap and reports its position', async () => {
    let releaseAll = () => {}
    const held = new Promise<void>((r) => {
      releaseAll = r
    })
    streamText.mockImplementation(() => ({
      toUIMessageStream: () =>
        new ReadableStream({
          async start(c) {
            await held
            c.enqueue({ type: 'text-delta', delta: 'done' })
            c.close()
          },
        }),
    }))

    const runs = Array.from({ length: 4 }, () => ({ ...baseOpts(), maxConcurrent: 3 }))
    const all = Promise.all(runs.map((o) => runSubagent(o)))
    // Let the three admitted children reach streamText.
    for (let i = 0; i < 20; i += 1) await Promise.resolve()

    expect(streamText).toHaveBeenCalledTimes(3)
    const queued = runs.filter((o) => o.events.onQueued.mock.calls.length > 0)
    expect(queued).toHaveLength(1)
    expect(queued[0].events.onQueued).toHaveBeenCalledWith(1)
    expect(queued[0].events.onStart).not.toHaveBeenCalled()

    releaseAll()
    await all
    // The queued child runs once a permit frees, rather than being dropped.
    expect(streamText).toHaveBeenCalledTimes(4)
    expect(queued[0].events.onStart).toHaveBeenCalled()
  })
})
