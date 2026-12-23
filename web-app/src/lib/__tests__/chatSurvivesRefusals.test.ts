/**
 * Chat with a server that will not take a request as it is. The transport, the
 * AI SDK and the fetch wrapper are real; only the server is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, readUIMessageStream, tool, type LanguageModel, type UIMessage } from 'ai'
import { answers, httpError, refuses, serverOf, settled, type Reply } from '@/test/scriptedServer'

const h = vi.hoisted(() => ({ model: undefined as unknown }))

vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => h.model) },
  DISPATCH_PARAM_KEY: '__janDispatch',
}))
vi.mock('@/hooks/useServiceHub', () => {
  const serviceHub = {
    mcp: () => ({ getTools: async () => [], getServerSummaries: async () => [] }),
    rag: () => ({ getTools: async () => [] }),
    models: () => ({ reloadModel: vi.fn() }),
  }
  return {
    useServiceStore: { getState: () => ({ serviceHub }) },
    getServiceHub: () => serviceHub,
  }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), warning: vi.fn() } }))

import { CustomChatTransport } from '../custom-chat-transport'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'
import { forgetServers } from '../model/patientModel'

const search = tool({
  description: 'search the web',
  inputSchema: jsonSchema<{ query: string }>({
    type: 'object',
    properties: { query: { type: 'string' } },
  }),
})

class Transport extends CustomChatTransport {
  override async refreshTools() {
    this.tools = { search }
  }
  protected override appliesChatToolGating() {
    return false
  }
}

const question: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

/** What the chat shows for one message: the reply, or the error. */
async function ask(transport: CustomChatTransport) {
  let message: UIMessage | undefined
  let error: unknown
  const stream = await transport.sendMessages({
    chatId: 'thread-1',
    messages: [question],
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })
  for await (const next of readUIMessageStream({ stream, onError: (e) => (error = e) })) {
    message = next
  }
  const text = (message?.parts ?? []).filter((p) => p.type === 'text')
  return { text: text.map((p) => (p as { text: string }).text).join(''), error }
}

const serve = (replies: Reply[]) => {
  const server = serverOf(replies)
  h.model = server.model as LanguageModel
  return server
}

const withModel = (model: Record<string, unknown> = {}) => {
  const entry = { id: 'main', capabilities: ['tools'], ...model }
  useModelProvider.setState({
    selectedProvider: 'gateway',
    selectedModel: entry as never,
    providers: [
      {
        provider: 'gateway',
        active: true,
        base_url: 'https://llm-host/v1',
        api_key: 'k',
        settings: [],
        models: [entry],
      } as never,
    ],
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  withModel()
  useGeneralSetting.setState({ fallbackModels: [] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a reply cap that the window cannot hold beside the message', () => {
  // models.dev lists Kimi K2 with 262,144 for both, and a server started with a
  // smaller window than the model has leaves the listed cap larger than it.
  it.each([
    ['as large as the window', 262_144, 262_144],
    ['larger than the window', 32_768, 65_536],
  ])('is no reason to refuse the message: %s', async (_, contextWindow, maxOutputTokens) => {
    withModel({ contextWindow, maxOutputTokens })
    const s = serve([answers('hello')])
    const out = await settled(ask(new Transport('sys', 'thread-1')))
    expect(out).toEqual({ text: 'hello', error: undefined })
    // What is sent has to fit: a server counts the cap with the message.
    expect(s.sent[0].limit ?? 0).toBeLessThan(contextWindow)
  })
})
