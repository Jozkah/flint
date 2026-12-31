/**
 * A Cowork run over a server that falters, end to end: the run loop, Cowork's
 * transport, the AI SDK and the patient model are real; the server is scripted
 * and the tools are a stub that counts.
 *
 * Each of these used to end the run where it happened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool, type LanguageModel, type UIMessage } from 'ai'
import {
  answers,
  asksForSummary,
  calls,
  delta,
  drops,
  httpError,
  readsPromptFor,
  refuses,
  repeat,
  says,
  sends,
  serverOf,
  settled,
  sumsUp,
  thinks,
  unreachable,
  within,
  type Reply,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({
  /** One model per creation, the last one for ever. */
  models: [] as unknown[],
  reloadModel: vi.fn(async () => undefined),
}))

vi.mock('../model-factory', () => ({
  ModelFactory: {
    createModel: vi.fn(async () => (h.models.length > 1 ? h.models.shift() : h.models[0])),
  },
  DISPATCH_PARAM_KEY: '__janDispatch',
}))
vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = {
    mcp: () => ({ getTools: async () => [], getServerSummaries: async () => [] }),
    rag: () => ({ getTools: async () => [] }),
    models: () => ({ reloadModel: h.reloadModel }),
  }
  return {
    useServiceStore: { getState: () => ({ serviceHub }) },
    getServiceHub: () => serviceHub,
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['main']),
  unloadLlamaModel: vi.fn(),
  cancelModelLoad: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning: vi.fn() } }))

import { CoworkChatTransport } from '../coworkTransport'
import { runTurn, type PendingToolCall } from '../coworkRunner'
import { createCompactRun } from '../cowork/run/compactRun'
import { DEFAULT_COMPACTION_POLICY } from '../compactionPolicy'
import { forgetAllServerLimits } from '../contextLimitRecovery'
import { useAppState } from '@/hooks/useAppState'
import { useModelProvider } from '@/hooks/useModelProvider'
import { forgetServers } from '../model/patientModel'

class Transport extends CoworkChatTransport {
  override async refreshTools() {
    this.tools = {
      write: tool({
        description: 'write a file',
        inputSchema: jsonSchema<{ path: string }>({
          type: 'object',
          properties: { path: { type: 'string' } },
        }),
      }),
    }
  }
}

const ask = (text = 'go'): UIMessage => ({
  id: 'u1',
  role: 'user',
  parts: [{ type: 'text', text }],
})

const useProvider = (provider: string, base_url?: string) =>
  useModelProvider.setState({
    selectedProvider: provider,
    selectedModel: { id: 'main', capabilities: ['tools'] } as never,
    providers: [
      {
        provider,
        active: true,
        ...(base_url ? { base_url } : {}),
        api_key: 'k',
        settings: [],
        models: [{ id: 'main', capabilities: ['tools'] }],
      } as never,
    ],
  })

/** The run's own compaction, for a model whose window is `runWindow`. */
function compaction(runWindow: number | null) {
  let learned: number | null = null
  return (transport: CoworkChatTransport) =>
    createCompactRun({
      sid: 's1',
      runId: 'r1',
      autoCompact: true,
      runWindow,
      compactionPolicy: DEFAULT_COMPACTION_POLICY,
      selectedProvider: 'gateway',
      selectedModelId: 'main',
      transport,
      summarize: async () => 'what happened so far',
      getLearnedWindow: () => learned,
      setLearnedWindow: (tokens) => {
        learned = tokens
      },
      setCompacting: () => {},
      pushLive: () => {},
    })
}

type Deps = Parameters<typeof runTurn>[0]['deps']

/** Runs one request against `model`, wired the way `runRequest` wires it. */
async function run(
  model: LanguageModel | LanguageModel[],
  {
    messages: history = [ask()],
    signal = new AbortController().signal,
    compacts,
    ...over
  }: Partial<Deps> & {
    messages?: UIMessage[]
    signal?: AbortSignal
    compacts?: ReturnType<typeof compaction>
  } = {}
) {
  h.models = Array.isArray(model) ? model : [model]
  const transport = new Transport('s1', {
    planMode: false,
    webSearch: false,
    subagentNames: [],
    allowSubagents: false,
    workspacePath: '/ws/s1',
    readOnlyFolder: null,
  })
  const rows: string[] = []
  const dispatched: PendingToolCall[] = []
  const started = Date.now()
  let id = 0
  const outcome = await settled(
    runTurn({
      messages: history,
      signal,
      deps: {
        sendStep: (messages, stepSignal, opts) => {
          transport.lengthRecoveryNext = opts?.lengthRecovery === true
          return transport.sendMessages({
            chatId: 's1',
            messages,
            abortSignal: stepSignal,
            trigger: 'submit-message',
            messageId: undefined,
          } as never)
        },
        stepFailure: () => transport.lastFailure,
        preflightRefusal: () => transport.lastPreflightRefusal,
        dispatch: async (call) => {
          dispatched.push(call)
          return { output: 'written' }
        },
        sink: {
          onText: () => {},
          onToolStart: (callId) => rows.push(callId),
          onToolDropped: (callId) => rows.splice(rows.indexOf(callId), 1),
          onToolArgsDelta: () => {},
          onToolCall: () => {},
        },
        onStep: () => {},
        nextMessageId: () => `a${id++}`,
        ...(compacts ? { compact: compacts(transport) } : {}),
        ...over,
      },
    })
  )
  const last = outcome.messages.at(-1)
  return {
    outcome,
    rows,
    dispatched,
    tookMs: Date.now() - started,
    answer: last?.parts.map((p) => (p.type === 'text' ? p.text : `<${p.type}>`)).join(''),
  }
}

const server = (...replies: Reply[]) =>
  serverOf(replies, (sent) => (asksForSummary(sent) ? sumsUp('what happened so far') : undefined))

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  forgetAllServerLimits()
  h.reloadModel.mockClear()
  useProvider('gateway', 'https://llm-host/v1')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  expect(useAppState.getState().connectionWaits).toEqual({})
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a Cowork run over a server that falters', () => {
  it('waits minutes for a server that is restarting, and carries on', async () => {
    const s = server(...repeat(9, httpError(503, 'Service Unavailable')), answers('done'))
    const out = await run(s.model)
    expect(out.outcome).toMatchObject({ stoppedBy: 'done', steps: 1 })
    expect(out.answer).toBe('done')
    expect(out.tookMs).toBeGreaterThan(60_000)
    // Nine waits and one answer, not every layer waiting in turn.
    expect(s.sent).toHaveLength(10)
  })

  it('lets a slow machine read its prompt for as long as it takes', async () => {
    const s = server(readsPromptFor(45, says('done'), delta({}, 'stop')))
    const out = await run(s.model)
    expect(out.outcome).toMatchObject({ stoppedBy: 'done', steps: 1 })
    expect(out.answer).toBe('done')
    expect(s.sent).toHaveLength(1)
  })

  it('finishes an answer whose connection dropped, as one message', async () => {
    const s = server(
      drops([says('The answer'), says(' is')]),
      sends(says('is forty-two.'), delta({}, 'stop'))
    )
    const out = await run(s.model)
    expect(out.outcome.stoppedBy).toBe('done')
    expect(out.outcome.messages).toHaveLength(2)
    expect(out.answer).toBe('The answer is forty-two.')
  })

  it('never runs a call whose arguments were cut off, and drops its row', async () => {
    const s = server(
      drops([thinks('hm'), calls('call_1', 'write', '{"path":"a')]),
      sends(calls('call_2', 'write', '{"path":"a.txt"}'), delta({}, 'tool_calls')),
      answers('done')
    )
    const out = await run(s.model)
    expect(out.outcome.stoppedBy).toBe('done')
    expect(out.dispatched).toMatchObject([
      { toolCallId: 'call_2', toolName: 'write', input: { path: 'a.txt' } },
    ])
    expect(out.rows).toEqual(['call_2'])
  })

  it('runs a call that arrived whole before the connection dropped, once', async () => {
    const s = server(drops([calls('call_1', 'write', '{"path":"a.txt"}')]), answers('done'))
    const out = await run(s.model)
    expect(out.outcome).toMatchObject({ stoppedBy: 'done', steps: 2 })
    expect(out.dispatched).toHaveLength(1)
    // The model is asked to go on from its result, not to call again.
    expect(s.sent[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
  })

  it('shortens the conversation and goes on when it is refused for its length', async () => {
    const s = server(
      httpError(400, "This model's maximum context length is 8192 tokens"),
      answers('done')
    )
    const compact = vi.fn(async (_: UIMessage[], why: string) =>
      why === 'context-error' ? [ask('shorter')] : null
    )
    const out = await run(s.model, { compact })
    expect(out.outcome.stoppedBy).toBe('done')
    expect(compact.mock.calls.filter((c) => c[1] === 'context-error')).toHaveLength(1)
    // With what the server said, which is where its real window is named.
    expect(compact.mock.calls.at(-1)?.[3 as never]).toMatchObject({ statusCode: 400 })
  })

  // A session carried on with a much smaller model, on a server that does not
  // say how small: the first shortening is a guess, and may not be enough.
  describe('a conversation several times the size of the window', () => {
    const long = Array.from({ length: 40 }, (_, at) => ({
      id: `m${at}`,
      role: at % 2 ? ('assistant' as const) : ('user' as const),
      parts: [{ type: 'text' as const, text: `turn ${at} `.repeat(1_000) }],
    }))
    const tooLong = httpError(400, 'The prompt is too long for this model.')
    const small = (tokens: number, refusal = tooLong) =>
      within(tokens, answers('done'), refusal)

    it('is shortened until it fits', async () => {
      const s = server(small(8_000))
      const out = await run(s.model, { messages: long, compacts: compaction(null) })
      expect(out.outcome.stoppedBy).toBe('done')
      expect(s.sent.length).toBeGreaterThan(2)
    })

    it.each([
      [
        'LM Studio',
        {
          error:
            'Trying to keep the first 90000 tokens when context the overflows. However, the model is loaded with context length of only 8000 tokens, which is not enough.',
        },
      ],
      ['an older vLLM', { object: 'error', message: "This model's maximum context length is 8000 tokens. However, you requested 90000 tokens" }],
      ['Qwen', { code: 'invalid_parameter_error', message: 'Range of input length should be [1, 8000]' }],
    ])('is shortened to the window %s names in words of its own', async (_who, body) => {
      const s = server(small(8_000, refuses(body)))
      const out = await run(s.model, { messages: long, compacts: compaction(null) })
      expect(out.outcome).toMatchObject({ stoppedBy: 'done' })
      // The number was read: nothing was guessed and tried first.
      expect(s.sent).toHaveLength(2)
      expect(JSON.stringify(s.sent[1].messages)).toContain('what happened so far')
    })

    it('is given up on when it never will', async () => {
      const s = server(small(10))
      const out = await run(s.model, { messages: long, compacts: compaction(null) })
      expect(out.outcome).toMatchObject({
        stoppedBy: 'error',
        errorText: 'The prompt is too long for this model.',
      })
      expect(s.sent.length).toBeLessThanOrEqual(4)
    })
  })

  // One `read` may return 64 KB, which is more than a small local window holds.
  // Nothing older is left to summarize, so the run used to end right there.
  describe('a tool result that fills the window by itself', () => {
    const WINDOW = 16_384
    const file = `HEAD ${'const a = 1\n'.repeat(5_400)} TAIL`
    const reads = (...ids: string[]) =>
      sends(
        ...ids.map((id, at) => calls(id, 'write', `{"path":"${id}.txt"}`, at)),
        delta({}, 'tool_calls')
      )
    const dispatch = async () => ({ output: file })
    const lastResult = (s: ReturnType<typeof serverOf>) =>
      String(s.sent.at(-1)?.messages.at(-1)?.content)

    it.each([
      ['known', WINDOW],
      ['learned from the refusal', null],
    ])('is shortened to fit a window that is %s', async (_, runWindow) => {
      const s = server(within(WINDOW, reads('c1')), within(WINDOW, answers('done')))
      const out = await run(s.model, { dispatch, compacts: compaction(runWindow) })
      expect(out.outcome).toMatchObject({ stoppedBy: 'done', steps: 2 })
      expect(lastResult(s)).toMatch(/^HEAD[^]*left out to fit the context window[^]*TAIL$/)
    })

    it('is shortened beside others as large in the same step', async () => {
      const s = server(within(WINDOW, reads('c1', 'c2', 'c3')), within(WINDOW, answers('done')))
      const out = await run(s.model, { dispatch, compacts: compaction(WINDOW) })
      expect(out.outcome).toMatchObject({ stoppedBy: 'done', steps: 2 })
      // All three calls keep their answer.
      expect(s.sent.at(-1)?.messages.filter((m) => m.role === 'tool')).toHaveLength(3)
    })

    it('does not stop a run that reads one such file after another', async () => {
      const s = server(
        ...Array.from({ length: 6 }, (_, at) => within(WINDOW, reads(`c${at}`))),
        within(WINDOW, answers('done'))
      )
      const out = await run(s.model, { dispatch, compacts: compaction(WINDOW) })
      expect([out.outcome.stoppedBy, out.outcome.steps, out.outcome.errorText]).toEqual([
        'done',
        7,
        undefined,
      ])
      // Made to fit before it is sent: none of them had to be refused first.
      expect(s.sent.filter((sent) => !asksForSummary(sent))).toHaveLength(7)
    })
  })

  it('ends at once, after one request, on what waiting cannot fix', async () => {
    for (const [status, message] of [
      [401, 'Incorrect API key provided'],
      [400, 'bad request'],
      [404, 'no such model'],
    ] as const) {
      const s = server(httpError(status, message))
      const out = await run(s.model)
      expect(out.outcome.stoppedBy).toBe('error')
      expect(out.outcome.errorText).toContain(message)
      expect(s.sent, message).toHaveLength(1)
    }
  })

  it('stops waiting the moment the user presses Stop', async () => {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20_000)
    const out = await run(server(httpError(503, 'down')).model, { signal: stop.signal })
    expect(out.outcome.stoppedBy).toBe('aborted')
    expect(out.tookMs).toBeLessThan(21_000)
  })

  it('gives up on a server that stays down, saying what it said', async () => {
    const out = await run(server(httpError(503, 'Service Unavailable')).model)
    expect(out.outcome).toMatchObject({ stoppedBy: 'error', errorText: 'Service Unavailable' })
    expect(out.tookMs).toBeGreaterThan(4 * 60_000)
    expect(out.tookMs).toBeLessThan(6 * 60_000)
  })

  it('loads a crashed local model again and carries on with it', async () => {
    useProvider('llamacpp')
    const dead = server(
      unreachable('127.0.0.1:3390 could not connect: tcp connect error (os error 10061)')
    )
    const loaded = server(answers('done'))
    const out = await run([dead.model, loaded.model])
    expect(out.outcome.stoppedBy).toBe('done')
    expect(h.reloadModel).toHaveBeenCalledTimes(1)
    expect(dead.sent).toHaveLength(1)
  })
})
