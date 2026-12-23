/**
 * Chat over a server that falters: what reaches the message, the status line
 * and the next request. The transport, the AI SDK and the patient model are
 * real; only the server is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  jsonSchema,
  lastAssistantMessageIsCompleteWithToolCalls,
  readUIMessageStream,
  tool,
  type LanguageModel,
  type UIMessage,
} from 'ai'
import {
  answers,
  calls,
  completes,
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
  unreachable,
} from '@/test/scriptedServer'

const h = vi.hoisted(() => ({
  models: {} as Record<string, unknown>,
  created: [] as string[],
  fallback: [] as string[],
  reloadModel: vi.fn(async () => undefined),
}))

vi.mock('../model-factory', () => ({
  ModelFactory: {
    createModel: vi.fn(async (id: string) => {
      h.created.push(id)
      return h.models[id]
    }),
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

import { CustomChatTransport } from '../custom-chat-transport'
import { useAppState } from '@/hooks/useAppState'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'
import { forgetServers } from '../model/patientModel'

const write = tool({
  description: 'write a file',
  inputSchema: jsonSchema<{ path: string }>({
    type: 'object',
    properties: { path: { type: 'string' } },
  }),
})

class Transport extends CustomChatTransport {
  override async refreshTools() {
    this.tools = { write }
  }
  protected override appliesChatToolGating() {
    return false
  }
}

const question: UIMessage = {
  id: 'u1',
  role: 'user',
  parts: [{ type: 'text', text: 'go' }],
}

const send = (
  transport: CustomChatTransport,
  abortSignal?: AbortSignal,
  messages: UIMessage[] = [question]
) =>
  transport.sendMessages({
    chatId: 'thread-1',
    messages,
    abortSignal,
    trigger: 'submit-message',
    messageId: undefined,
  })

/** The message a chat ends up with, and the error it would show. */
async function reply(
  transport: CustomChatTransport,
  abortSignal?: AbortSignal,
  messages?: UIMessage[]
) {
  let message: UIMessage | undefined
  let error: unknown
  for await (const next of readUIMessageStream({
    stream: await send(transport, abortSignal, messages),
    onError: (e) => {
      error = e
    },
  })) {
    message = next
  }
  const text = (message?.parts ?? []).filter((p) => p.type === 'text')
  return { message, error, text: text.map((p) => (p as { text: string }).text) }
}

const serve = (id: string, replies: Parameters<typeof serverOf>[0]) => {
  const server = serverOf(replies)
  h.models[id] = server.model as LanguageModel
  return server
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  h.models = {}
  h.created = []
  const model = (id: string) => ({ id, capabilities: ['tools'] })
  useModelProvider.setState({
    selectedProvider: 'gateway',
    selectedModel: model('main') as never,
    providers: [
      {
        provider: 'gateway',
        active: true,
        base_url: 'https://llm-host/v1',
        api_key: 'k',
        settings: [],
        models: [model('main'), model('spare')],
      } as never,
    ],
  })
  useGeneralSetting.setState({ fallbackModels: [] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Chat over a server that falters', () => {
  it('finishes a reply whose connection dropped, as the one reply it is', async () => {
    serve('main', [
      drops([says('The answer'), says(' is')]),
      sends(says('is forty-two.'), delta({}, 'stop')),
    ])
    const out = await settled(reply(new Transport('sys', 'thread-1')))
    expect(out.error).toBeUndefined()
    expect(out.text).toEqual(['The answer is forty-two.'])
  })

  it('lets a slow machine read its prompt for as long as it takes', async () => {
    const s = serve('main', [readsPromptFor(45, says('hi'), delta({}, 'stop'))])
    const out = await settled(reply(new Transport('sys', 'thread-1')))
    expect(out).toMatchObject({ text: ['hi'], error: undefined })
    expect(s.sent).toHaveLength(1)
  })

  it('waits for a server that is restarting, and says that it does', async () => {
    serve('main', [
      answers('hi'),
      ...repeat(6, httpError(503, 'Service Unavailable')),
      answers('back'),
    ])
    const transport = new Transport('sys', 'thread-1')
    await settled(reply(transport))
    const waits: unknown[] = []
    const off = useAppState.subscribe((s) => waits.push(s.connectionWaits?.['thread-1']))
    const out = await settled(reply(transport)).finally(off)
    expect(out).toMatchObject({ text: ['back'], error: undefined })
    expect(waits).toContainEqual(
      expect.objectContaining({ reason: 'Service Unavailable', until: expect.any(Number) })
    )
    expect(useAppState.getState().connectionWaits).toEqual({})
  })

  it('stops waiting, and saying so, on Stop', async () => {
    serve('main', [answers('hi'), unreachable()])
    const transport = new Transport('sys', 'thread-1')
    await settled(reply(transport))
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 10_000)
    const started = Date.now()
    await settled(reply(transport, stop.signal).catch(() => {}))
    expect(Date.now() - started).toBeLessThan(11_000)
    expect(useAppState.getState().connectionWaits).toEqual({})
  })

  it('settles a tool call it lost half-written, without asking for another turn', async () => {
    serve('main', [
      drops([says('Let me'), calls('call_1', 'write', '{"path":"a')]),
      sends(says('leave it.'), delta({}, 'stop')),
    ])
    const { message, text } = await settled(reply(new Transport('sys', 'thread-1')))
    expect(text.join('')).toBe('Let me leave it.')
    const card = message?.parts.find((p) => p.type === 'tool-write') as { state?: string }
    expect(card.state).toBe('output-error')
    // A settled call in the last step is what makes the chat send again.
    expect(lastAssistantMessageIsCompleteWithToolCalls({ messages: [question, message!] })).toBe(
      false
    )
  })

  it('runs a tool call that arrived whole before the connection dropped', async () => {
    serve('main', [drops([calls('call_1', 'write', '{"path":"a.txt"}')])])
    const { message, error } = await settled(reply(new Transport('sys', 'thread-1')))
    expect(error).toBeUndefined()
    expect(message?.parts.find((p) => p.type === 'tool-write')).toMatchObject({
      state: 'input-available',
      input: { path: 'a.txt' },
    })
    expect((message?.metadata as { finishReason?: string }).finishReason).toBe('tool-calls')
  })

  it('moves to the fallback model within seconds instead of waiting', async () => {
    useGeneralSetting.setState({ fallbackModels: ['gateway::spare'] })
    const main = serve('main', [answers('hi'), httpError(503, 'down')])
    serve('spare', [answers('from the spare')])
    const transport = new Transport('sys', 'thread-1')
    await settled(reply(transport))
    const started = Date.now()
    const out = await settled(reply(transport))
    expect(out.text).toEqual(['from the spare'])
    expect(main.sent).toHaveLength(4)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  describe("on Flint's own engine, when it dies", () => {
    const CUT =
      'localhost:3141 failed: error decoding response body: connection reset (os error 10054)'
    const waits = () => {
      const seen: unknown[] = []
      const off = useAppState.subscribe((s) => seen.push(s.connectionWaits?.['thread-1']))
      return { seen, off }
    }
    beforeEach(() => {
      h.reloadModel.mockClear()
      useModelProvider.setState((s) => ({
        selectedProvider: 'llamacpp',
        providers: [
          ...s.providers,
          {
            provider: 'llamacpp',
            active: true,
            settings: [],
            models: [{ id: 'main', capabilities: ['tools'] }],
          } as never,
        ],
      }))
    })

    it('goes on with the reply from where it was, once the model is loaded again', async () => {
      const dead = serve('main', [drops([says('The lamp was l')], CUT)])
      let loaded!: ReturnType<typeof serve>
      h.reloadModel.mockImplementationOnce(async () => {
        loaded = serve('main', [sends(says('it at dusk.'), delta({}, 'stop'))])
        return undefined
      })
      const { seen, off } = waits()
      const out = await settled(reply(new Transport('sys', 'thread-1'))).finally(off)
      expect(out.error).toBeUndefined()
      expect(out.text).toEqual(['The lamp was lit at dusk.'])
      expect(h.reloadModel).toHaveBeenCalledTimes(1)
      expect(dead.sent).toHaveLength(1)
      expect(loaded.sent[0].messages.at(-1)).toMatchObject({ role: 'assistant' })
      // No time is known for a load.
      expect(seen).toContainEqual(expect.objectContaining({ until: null }))
      expect(useAppState.getState().connectionWaits).toEqual({})
    })

    it('asks the fallback model at once, unless the reply had begun', async () => {
      useGeneralSetting.setState({ fallbackModels: ['gateway::spare'] })
      serve('spare', [answers('from the spare')])
      serve('main', [unreachable(CUT)])
      const out = await settled(reply(new Transport('sys', 'thread-1')))
      expect(out.text).toEqual(['from the spare'])
      expect(h.reloadModel).not.toHaveBeenCalled()

      serve('main', [drops([says('The lamp')], CUT), sends(says(' was lit.'), delta({}, 'stop'))])
      const begun = await settled(reply(new Transport('sys', 'thread-2')))
      expect(begun.text).toEqual(['The lamp was lit.'])
      expect(h.reloadModel).toHaveBeenCalledTimes(1)
    })
  })

  // Both used to end the chat: xAI's words were not known for what they mean, and
  // of vLLM's the SDK had kept "Bad Request".
  it.each([
    ['xAI', { error: { message: "This model's maximum prompt length is 8000 but the request contains 90000 tokens." } }],
    ['an older vLLM', { object: 'error', message: "This model's maximum context length is 8000 tokens. However, you requested 90000 tokens" }],
  ])('shortens a chat that %s says is too long, and goes on', async (_who, body) => {
    const server = serve('main', [refuses(body), completes('what was said'), answers('Here you go.')])
    const long = Array.from({ length: 40 }, (_, at) => ({
      id: `m${at}`,
      role: at % 2 ? ('assistant' as const) : ('user' as const),
      parts: [{ type: 'text' as const, text: `turn ${at} `.repeat(1_000) }],
    }))
    const out = await settled(reply(new Transport('sys', 'thread-1'), undefined, [...long, question]))
    expect(out.error).toBeUndefined()
    expect(out.text).toEqual(['Here you go.'])
    const sizes = server.sent.map((s) => JSON.stringify(s.messages).length)
    expect(sizes.at(-1)).toBeLessThan(8_000 * 4)
  })

  it('reports what a server refuses at once, in its own words', async () => {
    const server = serve('main', [httpError(401, 'Incorrect API key provided')])
    const out = await settled(reply(new Transport('sys', 'thread-1')))
    expect(String(out.error)).toContain('Incorrect API key provided')
    expect(server.sent).toHaveLength(1)
  })
})
