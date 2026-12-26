import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { UIMessage } from 'ai'

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      getProviderByName: (name: string) => ({
        base_url: name === 'openai' ? 'https://api.openai.com/v1' : 'http://127.0.0.1:8000/v1',
      }),
    }),
  },
}))
vi.mock('@/lib/toolActivity', () => ({ recordLifecycle: vi.fn() }))

import { createCompactRun } from '../compactRun'
import { isUnfittableRequest } from '../unfittable'
import { DEFAULT_COMPACTION_POLICY } from '@/lib/compactionPolicy'
import { forgetAllServerLimits, serverReportedLimit } from '@/lib/contextLimitRecovery'
import { learnServerLimit } from '@/lib/runningWindow'

// vLLM's standard refusal for a 205.6K prompt against a 200K server.
const REFUSAL_BODY = {
  object: 'error',
  message:
    "This model's maximum context length is 200000 tokens. However, you requested 205640 tokens (205128 in the messages, 512 in the completion). Please reduce the length of the messages or completion.",
  type: 'BadRequestError',
  param: null,
  code: 400,
}
const refusal = Object.assign(new Error(REFUSAL_BODY.message), { data: REFUSAL_BODY })

const known = (tokens: number) => ({ known: 'estimated' as const, tokens })
const msgs: UIMessage[] = Array.from({ length: 30 }, (_, i) => ({
  id: `m${i}`,
  role: i % 2 ? 'assistant' : 'user',
  parts: [{ type: 'text', text: `turn ${i} `.repeat(50) }],
})) as UIMessage[]

function setup(
  tools: number,
  conversation: number,
  afterCompaction = conversation,
  window = 200000,
  selectedProvider = 'vllm',
  replyCap?: number
) {
  let learned: number | null = null
  let calls = 0
  const learn = vi.fn((tokens: number) => {
    learned = tokens
  })
  const summarize = vi.fn(async () => 'summary')
  const run = createCompactRun({
    sid: 's',
    runId: 'r',
    autoCompact: true,
    // The provider listed 262,144; the server runs at 200,000.
    runWindow: 262144,
    compactionPolicy: DEFAULT_COMPACTION_POLICY,
    selectedProvider,
    selectedModelId: 'qwen3',
    transport: {
      measureContext: () =>
        ({
          categories: {
            instructions: known(4000),
            skills: known(0),
            repositoryMap: known(0),
            conversation: known(calls++ === 0 ? conversation : afterCompaction),
            tools: known(tools),
          },
          budget: known(window),
        }) as never,
      toolsFor: () =>
        Object.fromEntries(Array.from({ length: 502 }, (_, i) => [`t${i}`, {}])) as never,
      replyCap: () => replyCap,
    },
    summarize,
    getLearnedWindow: () => learned,
    setLearnedWindow: learn,
    setCompacting: () => {},
    pushLive: () => {},
  })
  return { run, summarize, learn, learnedWindow: () => learned }
}

describe('a context-length refusal in a Cowork run', () => {
  beforeEach(() => forgetAllServerLimits())

  it('sends the conversation again as it is when a small window drops enough tools', async () => {
    const refused = {
      error: {
        code: 400,
        message: 'request (16537 tokens) exceeds the available context size (16384 tokens), try increasing it',
        type: 'exceed_context_size_error',
        n_prompt_tokens: 16537,
        n_ctx: 16384,
      },
    }
    let learned: number | null = null
    const summarize = vi.fn(async () => 'summary')
    const learn = vi.fn((tokens: number) => {
      learned = tokens
    })
    const run = createCompactRun({
      sid: 's',
      runId: 'r',
      autoCompact: true,
      // A custom server that never said what its window is.
      runWindow: null,
      compactionPolicy: DEFAULT_COMPACTION_POLICY,
      selectedProvider: 'llama.cpp',
      selectedModelId: 'qwen3-4b',
      transport: {
        measureContext: () =>
          ({
            categories: {
              instructions: known(learned ? 1800 : 2400),
              skills: known(0),
              repositoryMap: known(0),
              conversation: known(2500),
              tools: known(learned ? 5500 : 11300),
            },
            budget: learned ? known(learned) : { known: false },
          }) as never,
        toolsFor: () => Object.fromEntries((learned ? ['read'] : ['read', 'task']).map((n) => [n, {}])) as never,
      },
      summarize,
      getLearnedWindow: () => learned,
      setLearnedWindow: learn,
      setCompacting: () => {},
      pushLive: () => {},
    })
    const history = msgs.slice(0, 8)
    const out = await run(
      history,
      'context-error',
      new AbortController().signal,
      Object.assign(new Error(refused.error.message), { data: refused })
    )
    expect(out).toBe(history)
    expect(summarize).not.toHaveBeenCalled()
    // The run decides which tools stay by what it has done so far.
    expect(learn).toHaveBeenCalledWith(16384, history)
  })

  it('learns the smaller window the server named, per endpoint', async () => {
    const { run, learnedWindow } = setup(10000, 3000)
    await run(msgs, 'context-error', new AbortController().signal, refusal).catch(() => null)
    expect(learnedWindow()).toBe(200000)
    expect(
      serverReportedLimit({
        provider: 'vllm',
        baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'qwen3',
      })?.contextTokens
    ).toBe(200000)
    expect(
      serverReportedLimit({ provider: 'other', baseUrl: 'http://x/v1', model: 'qwen3' })
    ).toBeNull()
  })

  it('takes over a window learned below it, once, and never a larger one', async () => {
    const endpoint = { provider: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', model: 'qwen3' }
    const found = (contextTokens: number) =>
      learnServerLimit(endpoint, { contextTokens, requestTokens: null, via: 'full-window' })
    const { run, learn } = setup(10_000, 3_000)
    const boundary = () => run(msgs, 'threshold', new AbortController().signal)
    found(300_000)
    await boundary()
    expect(learn).not.toHaveBeenCalled()
    found(200_000)
    await boundary()
    await boundary()
    expect(learn.mock.calls).toEqual([[200_000, msgs]])
  })

  it('compacts early when the next step is expected to cross the trigger', async () => {
    // 140,000 of 200,000: under the trigger, and 30,000 more would cross it.
    const early = (headroom?: number) => {
      const { run, summarize } = setup(10_000, 126_000, 20_000)
      return run(msgs, 'threshold', new AbortController().signal, undefined, headroom).then(
        () => summarize.mock.calls.length > 0
      )
    }
    expect(await early()).toBe(false)
    expect(await early(5_000)).toBe(false)
    expect(await early(30_000)).toBe(true)
  })

  it('stops with the tool breakdown instead of summarizing when tools fill the window', async () => {
    const { run, summarize } = setup(189000, 12000)
    const error = await run(msgs, 'context-error', new AbortController().signal, refusal).then(
      () => null,
      (e) => e
    )
    expect(isUnfittableRequest(error)).toBe(true)
    expect(error.message).toMatch(/Most of it is the tool definitions \(502 tools\)/)
    expect(error.message).toMatch(/turn off MCP servers or tools/)
    expect(summarize).not.toHaveBeenCalled()
  })

  // "Raise Max Context Tokens in Assistant settings": nothing the server reads.
  it.each([
    ['llamacpp', "or raise this model's Context Size in its settings"],
    ['vllm', 'or start its server with a larger context window'],
    ['openai', 'or pick a model with a larger context window'],
  ])('says what gives a model of %s more room', async (provider, way) => {
    const { run } = setup(7000, 200, 200, 8192, provider)
    const error = await run(
      msgs,
      'context-error',
      new AbortController().signal,
      new Error('request (11200 tokens) exceeds the available context size (8192 tokens)')
    ).then(
      () => null,
      (e) => e
    )
    expect(error.message).toContain(way)
    expect(error.message).not.toContain('Max Context Tokens')
  })

  // 12,536 of 17,284 tokens were tools and instructions, in a window of 16,384:
  // the run ended there, though the rest folds to a tenth of what it was.
  it('folds the conversation while there is room beside the tools', async () => {
    const { run, summarize } = setup(8536, 4748, 600, 16384)
    const out = await run(
      msgs,
      'context-error',
      new AbortController().signal,
      new Error('request (17284 tokens) exceeds the available context size (16384 tokens)')
    )
    expect(summarize).toHaveBeenCalled()
    expect(Array.isArray(out)).toBe(true)
  })

  it('lets the single resend go when a compacted request is only slightly over by estimate', async () => {
    const { run, summarize } = setup(100000, 150000, 95000)
    const out = await run(msgs, 'context-error', new AbortController().signal, refusal)
    expect(summarize).toHaveBeenCalled()
    expect(Array.isArray(out)).toBe(true)
  })

  it('refuses without resending when a compacted request is clearly over', async () => {
    const { run } = setup(100000, 150000, 120000)
    const error = await run(msgs, 'context-error', new AbortController().signal, refusal).then(
      () => null,
      (e) => e
    )
    expect(isUnfittableRequest(error)).toBe(true)
  })
})

describe('a window that the fixed part nearly fills', () => {
  const step = (messages: UIMessage[], conversation: number) => {
    const { run, summarize } = setup(3300, conversation, conversation, 8192)
    return { summarize, out: run(messages, 'threshold', new AbortController().signal) }
  }

  it('does not summarize a conversation that is shorter than a summary', async () => {
    const { out, summarize } = step(msgs.slice(0, 3), 300)
    expect(await out).toBeNull()
    expect(summarize).not.toHaveBeenCalled()
  })

  it('still folds one that has grown', async () => {
    const { out, summarize } = step(msgs.slice(0, 12), 1300)
    expect(await out).not.toBeNull()
    expect(summarize).toHaveBeenCalled()
  })

  // Instructions and tools of 9,490 tokens in a window of 16,384.
  const boundary = (conversation: number, headroom?: number, replyCap?: number) => {
    const { run, summarize } = setup(5_490, conversation, 500, 16_384, 'vllm', replyCap)
    const many = conversation > 3_000 ? 14 : 3
    const messages = Array.from({ length: many }, (_, i) => ({
      id: `m${i}`,
      role: i ? 'assistant' : 'user',
      parts: [{ type: 'text', text: `${i} said `.repeat(many === 3 ? conversation / 6 : 110) }],
    })) as UIMessage[]
    return { summarize, out: run(messages, 'threshold', new AbortController().signal, undefined, headroom) }
  }

  it('does not fold it for one step that brought back a lot', async () => {
    const { out, summarize } = boundary(2_400, 1_500)
    expect(await out).toBeNull()
    expect(summarize).not.toHaveBeenCalled()
  })

  it('folds it far enough for more than the step to come', async () => {
    const out = await boundary(3_700).out
    // Eight would have fit as well, and one more step would not have.
    expect(out?.slice(-4).map((m) => m.id)).toEqual(['m10', 'm11', 'm12', 'm13'])
    expect(out?.some((m) => m.id === 'm9')).toBe(false)
  })

  it.each([
    ['nobody has limited', undefined, false],
    // The server counts all of it with the request.
    ['may be this long', 2_500, true],
    ['would not have fit to its limit anyway', 4_000, false],
  ])('leaves it the room of a reply that %s', async (_reply, replyCap, folded) => {
    const { out, summarize } = boundary(2_900, undefined, replyCap)
    expect(!!(await out)).toBe(folded)
    expect(summarize.mock.calls.length > 0).toBe(folded)
  })
})
