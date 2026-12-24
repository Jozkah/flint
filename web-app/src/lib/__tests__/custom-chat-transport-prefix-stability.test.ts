import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { useLeanToolsConfig } from '@/hooks/useLeanToolsConfig'
import type { UIMessage } from '@ai-sdk/react'

// Capture every streamText({...}) call so we can compare the prompt prefix
// (system + tools + prior model messages) across consecutive turns.
const streamTextCalls: Array<Record<string, unknown>> = []

const h = vi.hoisted(() => ({
  disabledTools: [] as string[],
  servers: ['srv'] as string[],
  instructions: {} as Record<string, string>,
  getRelevantTools: vi.fn(),
  getModelProps: vi.fn(),
  /** What a server of the user's own says it runs the model in. */
  serverWindow: vi.fn(async (): Promise<number | null> => null),
  assistantParameters: null as Record<string, unknown> | null,
  providerId: 'openai',
  serviceHub: null as unknown,
  /** What the coming requests stream back; an empty stream when it runs out. */
  replies: [] as Array<unknown[]>,
}))

const mcpService = {
  getTools: vi.fn(async () => []),
  getToolsForServers: vi.fn(async () => []),
  getServerSummaries: vi.fn(async () =>
    h.servers.map((name) => ({ name, capabilities: [], description: '', instructions: h.instructions[name] }))
  ),
}

h.serviceHub = {
  mcp: () => mcpService,
  rag: () => ({ getTools: async () => [] }),
}

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    streamText: (args: Record<string, unknown>) => {
      streamTextCalls.push(args)
      return {
        toUIMessageStream: () => {
          const chunks = h.replies.shift() ?? []
          return new ReadableStream({
            pull(controller) {
              const next = chunks.shift()
              if (next instanceof Error) controller.error(next)
              else if (next) controller.enqueue(next)
              else controller.close()
            },
          })
        },
      }
    },
  }
})

const provider = {
  provider: 'openai',
  api_key: 'k',
  models: [],
  settings: [] as Array<{ key: string; controller_props: { value: boolean } }>,
}
const selectedModel = { id: 'gpt', capabilities: ['tools'] }

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: h.serviceHub }) },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: {
    getState: () => ({ getDisabledTools: () => h.disabledTools }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      // A pick replaces the model, as in the app: a run holds the one it began on.
      selectedModel: { ...selectedModel },
      selectedProvider: h.providerId,
      getProviderByName: () => provider,
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: {
    getState: () => ({
      currentAssistant: h.assistantParameters
        ? { parameters: h.assistantParameters }
        : null,
    }),
  },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: {} }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: {
    getState: () => ({ settings: { enableSmartToolRouting: true } }),
  },
}))
// Every getState() setter is a no-op; unknown reads (currentStreamThreadId)
// resolve to undefined.
vi.mock('@/hooks/useAppState', () => ({
  useAppState: {
    getState: () =>
      new Proxy(
        {},
        {
          get: () => () => undefined,
        }
      ),
  },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['llama-local']),
  unloadLlamaModel: vi.fn(),
}))
vi.mock('@/lib/llamacppRouterProps', () => ({
  getLlamacppExtension: () => ({ getModelProps: h.getModelProps }),
}))
vi.mock('@/lib/runningWindow', () => ({ serverRunningWindow: h.serverWindow }))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: h.getRelevantTools },
}))
vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))
vi.mock('@/lib/reasoningProviderOptions', () => ({
  buildReasoningProviderOptions: () => undefined,
  buildReasoningBodyParams: () => undefined,
  buildVerbosityProviderOptions: () => undefined,
  mergeProviderOptions: () => undefined,
}))
vi.mock('@/lib/providerCaps', () => ({
  isPredefinedRemoteProvider: () => false,
  getProviderApiType: () => 'openai',
}))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => ({ modelId: 'gpt' })) },
  // The transport tags each model with the conversation it belongs to, so the
  // provider transport can record what was sent.
  DISPATCH_PARAM_KEY: '__janDispatch',
}))

import { CustomChatTransport } from '../custom-chat-transport'
import { ModelFactory } from '../model-factory'
import { continuePrompt } from '../chat/transport/continuation'
import { useModelOverrides } from '@/hooks/useModelOverrides'
import { useContextBreakdown } from '@/hooks/useContextBreakdown'

const user = (id: string, text: string): UIMessage =>
  ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage
const assistant = (id: string, text: string): UIMessage =>
  ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as UIMessage

async function drain(stream: ReadableStream): Promise<void> {
  const reader = stream.getReader()
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done } = await reader.read()
    if (done) break
  }
}

const send = (transport: CustomChatTransport, messages: UIMessage[]) =>
  transport.sendMessages({
    chatId: 'thread-1',
    messages,
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })

describe('CustomChatTransport prompt-prefix stability across turns', () => {
  beforeEach(() => {
    // These pin trimming and reserves against the full prompt.
    useLeanToolsConfig.setState({ smallContextMode: 'never' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = ['srv']
    h.providerId = 'openai'
    h.assistantParameters = null
    h.getModelProps.mockReset()
    provider.provider = 'openai'
    provider.settings = []
    selectedModel.id = 'gpt'
    selectedModel.capabilities = ['tools']
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([
      { name: 'tool_a', description: 'a', inputSchema: {}, server: 'srv' },
    ])
  })

  it('sends a byte-identical prefix (system + tools + prior turns) on the next turn', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    const turn1 = [user('u1', 'hello')]
    await drain(await send(transport, turn1))

    // A new turn: prior turn + assistant reply + new user question.
    const turn2 = [
      ...turn1,
      assistant('a1', 'hi there'),
      user('u2', 'again'),
    ]
    await drain(await send(transport, turn2))

    expect(streamTextCalls).toHaveLength(2)
    const [first, second] = streamTextCalls

    // System prompt is byte-identical.
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system))

    // Tool set is byte-identical (frozen for the thread's lifetime).
    expect(JSON.stringify(Object.keys(second.tools as object))).toBe(
      JSON.stringify(Object.keys(first.tools as object))
    )

    // The prior turn's model messages are re-serialized byte-for-byte, so the
    // second request's message array starts with turn 1's exact prefix.
    const firstMessages = first.messages as unknown[]
    const secondMessages = second.messages as unknown[]
    expect(secondMessages.length).toBeGreaterThan(firstMessages.length)
    expect(
      JSON.stringify(secondMessages.slice(0, firstMessages.length))
    ).toBe(JSON.stringify(firstMessages))
  })

  it('sends the instructions of the servers it offers tools from, unchanged between turns', async () => {
    h.servers = ['srv', 'idle']
    h.instructions = { srv: 'call tool_a before anything else', idle: 'not offered' }
    try {
      const transport = new CustomChatTransport('you are jan', 'thread-1')
      const turn1 = [user('u1', 'hello')]
      await drain(await send(transport, turn1))
      await drain(await send(transport, [...turn1, assistant('a1', 'hi'), user('u2', 'again')]))
      const [first, second] = streamTextCalls.map((call) => JSON.stringify(call.system))
      expect(first).toContain('call tool_a before anything else')
      expect(first).not.toContain('not offered')
      expect(second).toBe(first)
    } finally {
      h.instructions = {}
    }
  })

  it('trims history to the loaded llama.cpp context window before streaming', async () => {
    h.providerId = 'llamacpp'
    h.getModelProps.mockResolvedValue({ nCtx: 4096 })
    provider.provider = 'llamacpp'
    provider.settings = [
      { key: 'ctx_shift', controller_props: { value: true } },
    ]
    selectedModel.id = 'llama-local'

    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(
      await send(transport, [
        user('u1', `old-user ${'context '.repeat(250)}`),
        assistant('a1', `old-assistant ${'context '.repeat(250)}`),
        user('u2', `latest-user ${'context '.repeat(250)}`),
      ])
    )

    const requestMessages = streamTextCalls[0].messages as unknown[]
    const serialized = JSON.stringify(requestMessages)
    expect(h.getModelProps).toHaveBeenCalledWith('llama-local')
    expect(requestMessages).toHaveLength(1)
    // What did not fit is told in short, ahead of the question.
    expect(serialized).toContain('Context compacted')
    expect(serialized).not.toContain(`old-user ${'context '.repeat(250)}`)
    expect(serialized).toContain('latest-user')
  })

  it('keeps the prefix stable when the third turn extends the second', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    const turn2 = [
      user('u1', 'hello'),
      assistant('a1', 'hi there'),
      user('u2', 'again'),
    ]
    await drain(await send(transport, turn2))

    const turn3 = [...turn2, assistant('a2', 'sure'), user('u3', 'more')]
    await drain(await send(transport, turn3))

    expect(streamTextCalls).toHaveLength(2)
    const [second, third] = streamTextCalls
    const secondMessages = second.messages as unknown[]
    const thirdMessages = third.messages as unknown[]
    expect(
      JSON.stringify(thirdMessages.slice(0, secondMessages.length))
    ).toBe(JSON.stringify(secondMessages))
  })

  it('keeps the configured limit when the live llama.cpp context is large enough', async () => {
    h.providerId = 'llamacpp'
    h.getModelProps.mockResolvedValue({ nCtx: 65_536 })
    h.assistantParameters = {
      max_context_tokens: 12_000,
      max_output_tokens: 2048,
    }
    provider.provider = 'llamacpp'
    selectedModel.id = 'llama-local'

    const transport = new CustomChatTransport('you are jan', 'thread-ctx-limit')
    await drain(
      await send(transport, [
        // About 700 estimated tokens each: the three fit the configured
        // 12,000-token window after output headroom and safety margin, and
        // would not fit the 4,096 the live context reports.
        user('u1', `first-user ${'context '.repeat(300)}`),
        assistant('a1', `first-assistant ${'context '.repeat(300)}`),
        user('u2', `latest-user ${'context '.repeat(300)}`),
      ])
    )

    const requestMessages = streamTextCalls[0].messages as unknown[]
    expect(h.getModelProps).toHaveBeenCalledWith('llama-local')
    expect(requestMessages).toHaveLength(3)
  })
})

describe('CustomChatTransport assistant completion (continuation prefill)', () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = ['srv']
    h.providerId = 'my-vllm'
    h.assistantParameters = null
    h.getModelProps.mockReset()
    provider.provider = 'my-vllm'
    provider.settings = []
    selectedModel.id = 'gpt'
    selectedModel.capabilities = ['tools']
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([
      { name: 'tool_a', description: 'a', inputSchema: {}, server: 'srv' },
    ])
  })

  const history: UIMessage[] = [
    user('u1', 'write a poem'),
    assistant('a1', 'here goes'),
    user('u2', 'continue'),
  ]

  it('resumes from a user turn for a provider that cannot prefill', async () => {
    h.providerId = 'openai'
    provider.provider = 'openai'
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    const messages = streamTextCalls[0].messages as Array<{
      role: string
      content: unknown
    }>
    expect(messages[messages.length - 2].role).toBe('assistant')
    expect(messages[messages.length - 2].content).toEqual([
      { type: 'text', text: 'Roses are red,' },
    ])
    expect(messages[messages.length - 1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: continuePrompt('Roses are red,'),
        },
      ],
    })
  })

  it('appends the partial content as a trailing assistant prefill message', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(1)
    const messages = streamTextCalls[0].messages as Array<{
      role: string
      content: unknown
    }>
    const last = messages[messages.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.content).toEqual([{ type: 'text', text: 'Roses are red,' }])
  })

  it('prefills reasoning so a turn stopped mid-thinking resumes inside <think>', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent({ reasoning: 'let me think', text: '' })
    await drain(await send(transport, history))

    const messages = streamTextCalls[0].messages as Array<{
      role: string
      content: unknown
    }>
    const last = messages[messages.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.content).toEqual([{ type: 'reasoning', text: 'let me think' }])
  })

  it('leaves the cached prefix byte-identical (prefill only appends)', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    // Normal send seeds the cache prefix.
    await drain(await send(transport, history))
    // Continuation send of the same history appends the prefill.
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(2)
    const [normal, cont] = streamTextCalls
    const normalMessages = normal.messages as unknown[]
    const contMessages = cont.messages as unknown[]

    // The prefill adds exactly one trailing message; everything before it is
    // re-serialized byte-for-byte, so llama.cpp reuses the KV cache.
    expect(contMessages).toHaveLength(normalMessages.length + 1)
    expect(JSON.stringify(contMessages.slice(0, normalMessages.length))).toBe(
      JSON.stringify(normalMessages)
    )
  })

  it('consumes the prefill once (next send appends nothing)', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')

    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))
    // A second send without re-setting must not re-append the prefill.
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(2)
    const [withPrefill, without] = streamTextCalls
    const withMessages = withPrefill.messages as unknown[]
    const withoutMessages = without.messages as unknown[]
    expect(withMessages).toHaveLength(withoutMessages.length + 1)
    const last = (withoutMessages[withoutMessages.length - 1] as {
      role: string
    }).role
    expect(last).toBe('user')
  })

  const start = { type: 'start' }
  const step = { type: 'start-step' }
  const tooLong = {
    type: 'error',
    errorText: "This model's maximum context length is 8192 tokens",
  }
  const lastOf = (call: Record<string, unknown>) =>
    (call.messages as Array<{ role: string; content: unknown }>).at(-1)
  /** The text a chat would show for a stream, and what it failed with. */
  const shownBy = async (stream: ReadableStream) => {
    const reader = stream.getReader()
    const shown: Array<[string, string]> = []
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return { shown, error: undefined }
        const { type, delta, toolName, errorText } = value as Record<string, string>
        if (delta !== undefined) shown.push([type.replace('-delta', ''), delta])
        if (toolName) shown.push(['tool', toolName])
        if (errorText) return { shown, error: errorText }
      }
    } catch (error) {
      return { shown, error: (error as Error).message }
    }
  }

  it('goes on from the same words when the first try is refused for its length', async () => {
    h.replies = [[start, step, tooLong]]
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    await drain(await send(transport, history))

    expect(streamTextCalls).toHaveLength(2)
    for (const call of streamTextCalls) {
      expect(lastOf(call)).toEqual({
        role: 'assistant',
        content: [{ type: 'text', text: 'Roses are red,' }],
      })
    }
  })

  it('is not put into the next message when it could not be sent', async () => {
    vi.mocked(ModelFactory.createModel).mockRejectedValueOnce(new Error('could not load'))
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    const { error } = await send(transport, history).then(shownBy, (e: Error) => ({ error: e.message }))
    expect(error).toContain('could not load')

    await drain(await send(transport, [...history, assistant('a2', 'x'), user('u3', 'and now?')]))
    expect(lastOf(streamTextCalls.at(-1)!)?.role).toBe('user')
  })

  // What a person had read is not taken from them because going on failed.
  it.each([
    ['the model does not load', () => {
      vi.mocked(ModelFactory.createModel).mockRejectedValueOnce(new Error('gone'))
    }],
    ['the server refuses', () => {
      h.replies = [[start, step, { type: 'error', errorText: 'gone' }]]
    }],
    ['the stream breaks', () => {
      h.replies = [[start, step, new Error('gone')]]
    }],
  ])('keeps what was written when %s', async (_, fail) => {
    fail()
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent({ reasoning: 'let me think', text: 'Roses are red,' })
    const { shown, error } = await shownBy(await send(transport, history))
    expect(shown).toEqual([['reasoning', 'let me think'], ['text', 'Roses are red,']])
    expect(error).toContain('gone')
  })

  it('keeps what was written when it is stopped before the first word', async () => {
    h.replies = [[start, step, { type: 'abort' }]]
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    expect((await shownBy(await send(transport, history))).shown).toEqual([
      ['text', 'Roses are red,'],
    ])
  })

  it('keeps what was written when the model goes on with a tool', async () => {
    h.replies = [[start, step, { type: 'tool-input-start', toolCallId: 'c', toolName: 'tool_a' }]]
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    expect((await shownBy(await send(transport, history))).shown).toEqual([
      ['text', 'Roses are red,'],
      ['tool', 'tool_a'],
    ])
  })

  it('joins what the model adds after the sources it names first', async () => {
    h.replies = [[
      start,
      step,
      { type: 'source-url', sourceId: 's', url: 'https://example.com' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: ' violets are blue.' },
      { type: 'text-end', id: 't' },
    ]]
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    transport.setContinueFromContent('Roses are red,')
    const reader = (await send(transport, history)).getReader()
    const blocks: string[] = []
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      const { type } = r.value as { type: string }
      if (type.endsWith('-start') && type !== 'start') blocks.push(type)
    }
    expect(blocks).toEqual(['text-start'])
  })

  it('is asked of the model that is chosen now, not the one that was stopped', async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(await send(transport, history))
    selectedModel.id = 'better'
    transport.setContinueFromContent('')
    await drain(await send(transport, [...history, assistant('a2', 'x')]))
    expect(vi.mocked(ModelFactory.createModel).mock.lastCall?.[0]).toBe('better')
  })
})

describe('resolveContextShift', () => {
  it('prefers the per-model choice and falls back to the global one', async () => {
    const { resolveContextShift } = await import('../custom-chat-transport')
    expect(resolveContextShift('on', false)).toBe(true)
    expect(resolveContextShift('off', true)).toBe(false)
    expect(resolveContextShift('auto', true)).toBe(true)
    expect(resolveContextShift(undefined, false)).toBe(false)
  })
})

describe('fixed seed reaches the model parameters', () => {
  const seedOf = () => {
    const calls = vi.mocked(ModelFactory.createModel).mock.calls
    return (calls[calls.length - 1][2] as Record<string, unknown>).seed
  }
  const run = async () => {
    const transport = new CustomChatTransport('you are jan', 'thread-1')
    await drain(await send(transport, [user('u1', 'hello')]))
  }

  beforeEach(() => {
    streamTextCalls.length = 0
    vi.mocked(ModelFactory.createModel).mockClear()
    h.providerId = 'openai'
    h.assistantParameters = null
    provider.provider = 'openai'
    provider.settings = []
    selectedModel.id = 'gpt'
    ;(selectedModel as Record<string, unknown>).settings = {
      seed: { controller_props: { value: '5' } },
    }
    useModelOverrides.getState().resetThread('thread-1')
  })

  it('uses the model default seed as a number', async () => {
    await run()
    expect(seedOf()).toBe(5)
  })

  it('lets a per-chat override beat the model default', async () => {
    useModelOverrides.getState().setForThread('thread-1', 'seed', 7)
    await run()
    expect(seedOf()).toBe(7)
  })

  it('lets the assistant parameter beat both', async () => {
    useModelOverrides.getState().setForThread('thread-1', 'seed', 7)
    h.assistantParameters = { seed: 99 }
    await run()
    expect(seedOf()).toBe(99)
  })

  it('sends no seed for a random (-1 or empty) model default', async () => {
    ;(selectedModel as Record<string, unknown>).settings = {
      seed: { controller_props: { value: '-1' } },
    }
    await run()
    expect(seedOf()).toBeUndefined()
  })
})

describe('CustomChatTransport reply reserve (local vs cloud)', () => {
  beforeEach(() => {
    useLeanToolsConfig.setState({ smallContextMode: 'never' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = []
    h.assistantParameters = { max_context_tokens: 32_768 }
    h.getModelProps.mockReset()
    h.getModelProps.mockResolvedValue({ nCtx: 32_768 })
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
    provider.settings = []
    selectedModel.capabilities = ['tools']
  })

  // About 25,300 estimated tokens: fits 32K, but not 32K minus an 8192 reserve.
  const big = () => [user('u1', `summarize ${'pasted '.repeat(12_650)}`)]

  it('sends a 25K prompt to a 32K local model instead of refusing it', async () => {
    h.providerId = 'llamacpp'
    provider.provider = 'llamacpp'
    selectedModel.id = 'llama-local'
    const transport = new CustomChatTransport('you are jan', 'thread-reserve-local')
    await drain(await send(transport, big()))
    expect(streamTextCalls).toHaveLength(1)
  })

  // It left 7K for the reply, and Flint refused it for not leaving 8K.
  it('sends it to a hosted model too, which has room to answer', async () => {
    h.providerId = 'openai'
    provider.provider = 'openai'
    selectedModel.id = 'gpt'
    const transport = new CustomChatTransport('you are jan', 'thread-reserve-cloud')
    await drain(await send(transport, big()))
    expect(streamTextCalls).toHaveLength(1)
  })

  it.each([
    ['no room for a reply at all', 16_300, {}],
    ['less than the reply the user asked for', 12_650, { max_output_tokens: 8_192 }],
  ])('refuses a hosted model a prompt that leaves %s', async (_what, words, parameters) => {
    h.providerId = 'openai'
    provider.provider = 'openai'
    selectedModel.id = 'gpt'
    h.assistantParameters = { max_context_tokens: 32_768, ...parameters }
    const transport = new CustomChatTransport('you are jan', 'thread-reserve-over')
    const prompt = [user('u1', `summarize ${'pasted '.repeat(words)}`)]
    await expect(send(transport, prompt)).rejects.toThrow('exceeds the available context size')
    expect(streamTextCalls).toHaveLength(0)
  })

  it('sends a hosted prompt that is over only by the learned calibration', async () => {
    h.providerId = 'openai'
    provider.provider = 'openai'
    selectedModel.id = 'gpt'
    const transport = new CustomChatTransport('you are jan', 'thread-reserve-calibrated')
    // An earlier reply reported 1.6x the heuristic count for this model.
    ;(transport as unknown as {
      contextEstimate: { observe(key: string, estimated: number, reported: number): void }
    }).contextEstimate.observe('openai:gpt', 1000, 1600)
    // About 22,000 heuristic tokens: fits 32K as counted, but not once
    // scaled by 1.6.
    const prompt = [user('u1', `summarize ${'pasted '.repeat(11_000)}`)]
    await drain(await send(transport, prompt))
    expect(streamTextCalls).toHaveLength(1)
    // The strict verdict is kept for a run loop with nothing left to fold.
    expect(transport.lastPreflightRefusal?.message).toMatch(/Most of it is the latest message/)
    // A request that fits on either count leaves none behind.
    await drain(await send(transport, [user('u2', 'hi')]))
    expect(transport.lastPreflightRefusal).toBeNull()
  })

  it('stops the same prompt on the calibrated count when nothing would recover a refusal', async () => {
    h.providerId = 'openai'
    provider.provider = 'openai'
    selectedModel.id = 'gpt'
    // Auto-compact off: a length refusal would reach the user as the
    // provider's raw text, so Flint's own breakdown stops it instead.
    h.assistantParameters = { max_context_tokens: 32_768, auto_compact: false }
    const transport = new CustomChatTransport('you are jan', 'thread-reserve-no-recovery')
    ;(transport as unknown as {
      contextEstimate: { observe(key: string, estimated: number, reported: number): void }
    }).contextEstimate.observe('openai:gpt', 1000, 1600)
    const prompt = [user('u1', `summarize ${'pasted '.repeat(11_000)}`)]
    await expect(send(transport, prompt)).rejects.toThrow(/Most of it is the latest message/)
    expect(streamTextCalls).toHaveLength(0)
  })
})

/**
 * A window nobody stated is guessed from the model's name: 32,768 for any Qwen3
 * or Mistral. A hosted one takes 128K and more, and Flint itself refused it a
 * 30K message.
 */
describe('CustomChatTransport with a window only guessed from the model name', () => {
  const at = provider as { base_url?: string }
  beforeEach(() => {
    useLeanToolsConfig.setState({ smallContextMode: 'never' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = []
    h.assistantParameters = null
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
    h.providerId = 'my-provider'
    provider.provider = 'my-provider'
    provider.settings = []
    selectedModel.id = 'qwen3-coder-plus'
    selectedModel.capabilities = ['tools']
  })
  afterEach(() => {
    delete at.base_url
  })
  const long = (n: number) => `summarize ${'pasted '.repeat(n)}`

  it('sends a hosted model a message longer than the guess', async () => {
    at.base_url = 'https://api.example.com/v1'
    const transport = new CustomChatTransport('you are jan', 'thread-guess-hosted')
    await drain(await send(transport, [user('u1', long(15_000))]))
    expect(streamTextCalls).toHaveLength(1)
  })

  it('sends it the whole conversation, not what would fit the guess', async () => {
    at.base_url = 'https://api.example.com/v1'
    const transport = new CustomChatTransport('you are jan', 'thread-guess-history')
    const messages = [
      user('u1', `the code word is heron. ${long(9_000)}`),
      assistant('a1', long(9_000)),
      user('u2', 'what was the code word?'),
    ]
    await drain(await send(transport, messages))
    expect(JSON.stringify(streamTextCalls[0].messages)).toContain('heron')
  })

  it('never refuses for a guess on a server of the local network either', async () => {
    at.base_url = 'http://192.168.1.20:5001/v1'
    const transport = new CustomChatTransport('you are jan', 'thread-guess-lan')
    await drain(await send(transport, [user('u1', long(15_000))]))
    expect(streamTextCalls).toHaveLength(1)
  })
})

describe("a server of the user's own", () => {
  const at = provider as { base_url?: string }
  beforeEach(() => {
    useLeanToolsConfig.setState({ smallContextMode: 'never' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = []
    h.assistantParameters = null
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
    h.providerId = 'ollama'
    provider.provider = 'ollama'
    provider.settings = []
    at.base_url = 'http://localhost:11434/v1'
    selectedModel.id = 'llama-x'
    selectedModel.capabilities = []
  })
  afterEach(() => {
    delete at.base_url
    h.serverWindow.mockReset()
    h.serverWindow.mockResolvedValue(null)
    useContextBreakdown.getState().clear('thread-own')
  })
  const long = (n: number) => 'pasted '.repeat(n)
  const messages = () => [
    user('u1', `the code word is heron. ${long(2_000)}`),
    assistant('a1', long(2_000)),
    user('u2', 'what was the code word?'),
  ]
  const sent = () => JSON.stringify(streamTextCalls[0].messages)

  // Ollama drops what is over its own window without a word, system prompt first.
  it('is not sent more than it runs with, whatever Max Context Tokens says', async () => {
    h.serverWindow.mockResolvedValue(4_096)
    h.assistantParameters = { max_context_tokens: 32_768, auto_compact: false }
    const transport = new CustomChatTransport('you are jan', 'thread-own')
    await drain(await send(transport, messages()))
    expect(sent()).not.toContain('heron')
    expect(transport.runningWindow).toBe(4_096)
  })

  it('is sent the whole chat again once it was restarted with more room', async () => {
    // What this chat was held to before.
    useContextBreakdown.getState().setWindow('thread-own', 4_096, 'llama-x')
    h.serverWindow.mockResolvedValue(32_768)
    const transport = new CustomChatTransport('you are jan', 'thread-own')
    await drain(await send(transport, messages()))
    expect(sent()).toContain('heron')
  })

  it('is held to what the chat last showed while it does not answer', async () => {
    useContextBreakdown.getState().setWindow('thread-own', 4_096, 'llama-x')
    h.assistantParameters = { auto_compact: false }
    const transport = new CustomChatTransport('you are jan', 'thread-own')
    await drain(await send(transport, messages()))
    expect(sent()).not.toContain('heron')
    expect(transport.runningWindow).toBeNull()
  })
})

describe('a window found to be small while the request is prepared', () => {
  /** Drops a tool when it is told, as Cowork does. */
  class Fits extends CustomChatTransport {
    fitted: number[][] = []
    protected override fitSmallWindow(messages: UIMessage[], window: number) {
      this.fitted.push([messages.length, window])
      this.tools = Object.fromEntries(
        Object.entries(this.tools).filter(([name]) => name !== 'tool_a')
      )
    }
  }
  const sentTools = () => Object.keys((streamTextCalls[0].tools as object | undefined) ?? {})

  beforeEach(() => {
    useLeanToolsConfig.setState({ smallContextMode: 'auto' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = ['srv']
    h.assistantParameters = null
    h.providerId = 'llamacpp'
    provider.provider = 'llamacpp'
    provider.settings = []
    selectedModel.id = 'llama-local'
    selectedModel.capabilities = ['tools']
    h.getModelProps.mockReset()
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([
      { name: 'tool_a', description: 'a', inputSchema: {}, server: 'srv' },
    ])
  })

  it('is told to the transport before that very request is built', async () => {
    h.getModelProps.mockResolvedValue({ nCtx: 16_384 })
    const transport = new Fits('you are jan', 'thread-fit')
    await drain(await send(transport, [user('u1', 'hi')]))
    expect(transport.fitted).toEqual([[1, 16_384]])
    expect(sentTools()).not.toContain('tool_a')
    expect(transport.runningWindow).toBe(16_384)
  })

  it('leaves the tools alone on a large one', async () => {
    h.getModelProps.mockResolvedValue({ nCtx: 131_072 })
    const transport = new Fits('you are jan', 'thread-fit-large')
    await drain(await send(transport, [user('u1', 'hi')]))
    expect(transport.fitted).toEqual([])
    expect(sentTools()).toContain('tool_a')
  })

  it('does not call a size out of the settings the running one', async () => {
    h.getModelProps.mockRejectedValue(new Error('not loaded'))
    h.assistantParameters = { max_context_tokens: 50_000 }
    const transport = new Fits('you are jan', 'thread-fit-configured')
    await drain(await send(transport, [user('u1', 'hi')]))
    expect(transport.runningWindow).toBeNull()
  })
})

describe('CustomChatTransport plain chat on a small window', () => {
  beforeEach(() => {
    useLeanToolsConfig.setState({ smallContextMode: 'auto' })
    streamTextCalls.length = 0
    h.disabledTools = []
    h.servers = []
    h.getModelProps.mockReset()
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
    provider.settings = []
    selectedModel.capabilities = ['tools']
  })

  const local = (window: number) => {
    h.providerId = 'llamacpp'
    provider.provider = 'llamacpp'
    selectedModel.id = 'llama-local'
    h.assistantParameters = { max_context_tokens: window }
    h.getModelProps.mockResolvedValue({ nCtx: window })
  }

  it('leaves the widget tools out of a 32K window', async () => {
    local(32_768)
    const transport = new CustomChatTransport('you are jan', 'thread-lean-small')
    await drain(await send(transport, [user('u1', 'hi')]))
    const tools = Object.keys((streamTextCalls[0].tools as object | undefined) ?? {})
    expect(tools).not.toContain('show_widget')
    expect(tools).not.toContain('visualize_read_me')
  })

  it('keeps them for a large window', async () => {
    local(131_072)
    const transport = new CustomChatTransport('you are jan', 'thread-lean-large')
    await drain(await send(transport, [user('u1', 'hi')]))
    expect(Object.keys(streamTextCalls[0].tools as object)).toContain('show_widget')
  })

  it('small-context mode: leaner tools and prompt at 50K, nothing changed at 131K or when never', async () => {
    const run = async (window: number, mode: 'auto' | 'always' | 'never') => {
      useLeanToolsConfig.setState({ smallContextMode: mode })
      local(window)
      streamTextCalls.length = 0
      const transport = new CustomChatTransport('you are jan', `thread-small-${window}-${mode}`)
      await drain(await send(transport, [user('u1', 'hi')]))
      return {
        tools: Object.keys((streamTextCalls[0].tools as object | undefined) ?? {}),
        system: String(streamTextCalls[0].system),
      }
    }
    const small = await run(50_000, 'auto')
    expect(small.tools).not.toContain('show_widget')
    expect(small.system).not.toContain('# Color')
    const never = await run(50_000, 'never')
    expect(never.tools).toContain('show_widget')
    expect(never.system).toContain('# Color')
    expect((await run(131_072, 'auto')).tools).toContain('show_widget')
    expect((await run(131_072, 'always')).tools).not.toContain('show_widget')
  })

  it('does not teach git/push rules when only read-only tools are offered', async () => {
    local(131_072)
    const transport = new CustomChatTransport('you are jan', 'thread-lean-rules')
    await drain(await send(transport, [user('u1', 'hi')]))
    expect(String(streamTextCalls[0].system)).not.toContain('force-pushing')
  })

  it('skips the retrieval note when every attached file is inline', () => {
    const transport = new CustomChatTransport('you are jan', 'thread-lean-files')
    const block = (mode: string) => [
      user('u1', `summarize\n\n[ATTACHED_FILES]\n- file_id: a, name: a.txt, type: txt, size: 9, mode: ${mode}\n[/ATTACHED_FILES]`),
    ]
    expect(transport.buildFilesSystemInstruction(block('inline'))).toBe('')
    expect(transport.buildFilesSystemInstruction(block('embeddings'))).toContain('retrieval tools')
  })
})
