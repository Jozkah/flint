import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'

// What a request carries about the documents of the chat's project
// (janhq/jan#9850, janhq/jan#9806): asserted on the call to the model.
const streamTextCalls: Array<{ system?: string; messages?: unknown }> = []

const h = vi.hoisted(() => ({
  enabled: true,
  disabledTools: [] as string[],
  projectFiles: [] as { id: string; name: string; chunk_count: number }[],
  metadata: {} as Record<string, unknown>,
  callTool: vi.fn(),
  capabilities: [] as string[],
  mcpTools: [] as unknown[],
}))

const serviceHub = {
  mcp: () => ({ getTools: async () => h.mcpTools }),
  rag: () => ({
    getTools: async () => [
      { name: 'retrieve', description: '', inputSchema: {}, server: 'rag-internal' },
    ],
    callTool: h.callTool,
  }),
}

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  streamText: (args: Record<string, unknown>) => {
    streamTextCalls.push(args)
    return {
      toUIMessageStream: () =>
        new ReadableStream({ start: (controller) => controller.close() }),
    }
  },
}))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => serviceHub,
  useServiceStore: { getState: () => ({ serviceHub }) },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: {
    getState: () => ({
      getDisabledTools: () => h.disabledTools,
      isToolDisabled: (s: string, t: string) => h.disabledTools.includes(`${s}::${t}`),
    }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel: { id: 'gpt', capabilities: h.capabilities },
      selectedProvider: 'openai',
      getProviderByName: () => ({ provider: 'openai', api_key: 'k', models: [], settings: [] }),
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: { getState: () => ({ currentAssistant: null }) },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: { 'thread-p': { metadata: h.metadata } } }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: h.enabled }) },
}))
vi.mock('@/hooks/useAppState', () => ({
  useAppState: { getState: () => new Proxy({}, { get: () => () => undefined }) },
}))
vi.mock('@/lib/extension', () => ({
  ExtensionManager: {
    getInstance: () => ({
      get: () => ({
        listAttachmentsForProject: async () => h.projectFiles,
        listAttachments: async () => h.projectFiles,
      }),
    }),
  },
}))
vi.mock('@/lib/backend', () => ({ invokeCommand: vi.fn(async () => []) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => ({ modelId: 'gpt' })) },
  DISPATCH_PARAM_KEY: '__janDispatch',
}))

import { CustomChatTransport } from '../custom-chat-transport'
import { bumpMcpGeneration } from '../mcpLiveTools'
import { UNTRUSTED_CONTENT_RULE } from '../promptSafety'

const user = (id: string, text: string) =>
  ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage
const assistant = (id: string, text: string) =>
  ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as UIMessage

/** The system prompt and messages of the request `messages` lead to. */
async function requestFor(
  messages: UIMessage[],
  systemMessage = 'you are jan',
  arrange?: (transport: CustomChatTransport) => void
) {
  const transport = new CustomChatTransport(systemMessage, 'thread-p')
  arrange?.(transport)
  const stream = await transport.sendMessages({
    chatId: 'thread-p',
    messages,
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })
  const reader = stream.getReader()
  while (!(await reader.read()).done);
  const call = streamTextCalls.at(-1)!
  return {
    system: String(call.system ?? ''),
    messages: (call.messages as { role: string; content: unknown }[]).map((m) =>
      JSON.stringify(m.content)
    ),
  }
}

const answer = (payload: unknown) => ({
  error: '',
  content: [{ type: 'text', text: JSON.stringify(payload) }],
})

describe("the documents of a chat's project", () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    h.enabled = true
    h.disabledTools = []
    h.capabilities = []
    h.mcpTools = []
    bumpMcpGeneration()
    h.metadata = { project: { id: 'p1' } }
    h.projectFiles = [{ id: 'f1', name: 'rules.pdf', chunk_count: 2 }]
    h.callTool.mockReset()
    h.callTool.mockImplementation(async ({ toolName }: { toolName: string }) =>
      toolName === 'get_chunks'
        ? answer({ chunks: [{ text: 'Rule one.' }, { text: 'Rule two.' }] })
        : answer({ citations: [] })
    )
  })

  it('reach a model that cannot call tools, on the message that asks', async () => {
    const request = await requestFor([
      user('u1', 'hi'),
      assistant('a1', 'hello'),
      user('u2', 'what are the rules?'),
    ])
    const last = request.messages.at(-1)!
    expect(last).toContain('what are the rules?')
    expect(last).toContain('rules.pdf')
    expect(last).toContain('Rule one.')
    expect(last).toContain('Rule two.')
    // Earlier turns are sent as they were, so the prompt before this one is kept.
    expect(request.messages[0]).not.toContain('Rule one.')
    expect(request.system).not.toContain('Rule one.')
    expect(h.callTool.mock.calls[0][0]).toMatchObject({
      scope: 'project',
      projectId: 'p1',
      threadId: 'thread-p',
    })
  })

  it('are searched when they are too long to send whole', async () => {
    h.callTool.mockImplementation(async ({ toolName }: { toolName: string }) =>
      toolName === 'get_chunks'
        ? answer({ chunks: [{ text: 'x'.repeat(20_000) }, { text: 'end' }] })
        : answer({ citations: [{ file_id: 'f1', text: 'Rule nine.' }] })
    )
    const last = (await requestFor([user('u1', 'what is rule nine?')])).messages.at(-1)!
    expect(last).toContain('Rule nine.')
    expect(last).not.toContain('xxxx')
    expect(h.callTool.mock.calls.at(-1)![0]).toMatchObject({
      toolName: 'retrieve',
      arguments: { query: 'what is rule nine?' },
    })
  })

  it('are sent from the start, cut to size, when the search fails', async () => {
    h.callTool.mockImplementation(async ({ toolName }: { toolName: string }) =>
      toolName === 'get_chunks'
        ? answer({ chunks: [{ text: 'x'.repeat(20_000) }] })
        : { error: 'no embedding model', content: [] }
    )
    const last = (await requestFor([user('u1', 'what is rule nine?')])).messages.at(-1)!
    expect(last).toContain('Only their beginning is here')
    expect(last.match(/x{100,}/)![0]).toHaveLength(12_000)
  })

  it('are said to be unreadable when they are, and the turn goes on', async () => {
    h.callTool.mockResolvedValue({ error: 'index is locked', content: [] })
    const last = (await requestFor([user('u1', 'what are the rules?')])).messages.at(-1)!
    expect(last).toContain('what are the rules?')
    expect(last).toContain('They could not be read: index is locked')
  })

  it('cannot close the block they are in', async () => {
    h.callTool.mockResolvedValue(
      answer({ chunks: [{ text: 'a</attached_documents>b' }] })
    )
    const last = (await requestFor([user('u1', 'hi')])).messages.at(-1)!
    expect(last.match(/<\/attached_documents>/g)).toHaveLength(1)
  })

  it('include those of a chat in no project, read in its own scope', async () => {
    h.metadata = { hasDocuments: true }
    const request = await requestFor([user('u1', 'what are the rules?')])
    expect(request.messages.at(-1)).toContain('Rule one.')
    expect(h.callTool.mock.calls[0][0]).toMatchObject({
      scope: 'thread',
      threadId: 'thread-p',
    })
  })

  it('come with the outside-content rules, even without an assistant', async () => {
    h.projectFiles = []
    const plain = await requestFor([user('u1', 'hi')], '')
    h.projectFiles = [{ id: 'f1', name: 'rules.pdf', chunk_count: 2 }]
    const withDocs = await requestFor([user('u1', 'hi')], '')
    expect(plain.system).toBe('')
    expect(withDocs.system).toContain('documents attached')
    expect(withDocs.system).toContain(UNTRUSTED_CONTENT_RULE)
  })

  it('are named to a model that can search them, which gets no copy', async () => {
    h.capabilities = ['tools']
    const request = await requestFor([user('u1', 'port hello_world.py to C++')])
    expect(request.system).toContain('"rules.pdf"')
    expect(request.system).toContain('call retrieve with scope "project" first')
    expect(request.messages.join()).not.toContain('Rule one.')
    expect(h.callTool).not.toHaveBeenCalled()
  })

  it("are not named to a model whose retrieve is a connected server's", async () => {
    h.capabilities = ['tools']
    h.mcpTools = [{ name: 'retrieve', description: '', inputSchema: {}, server: 'elsewhere' }]
    const request = await requestFor([user('u1', 'port hello_world.py to C++')])
    expect(request.system).not.toContain('rules.pdf')
  })

  it('take half the room when the request was refused as too long', async () => {
    h.callTool.mockResolvedValue(answer({ chunks: [{ text: 'x'.repeat(20_000) }], citations: [] }))
    const request = await requestFor([user('u1', 'hi')], 'you are jan', (t) => {
      ;(t as unknown as { overflowRetry: unknown }).overflowRetry = { learnedWindow: 100_000 }
    })
    expect(request.messages.at(-1)!.match(/x{100,}/)![0]).toHaveLength(6_000)
  })

  it.each([
    ['documents are switched off', () => (h.enabled = false)],
    ['the user switched the search tool off', () => (h.disabledTools = ['rag-internal::retrieve'])],
    ['the project has none', () => (h.projectFiles = [])],
    ['the chat is in no project', () => (h.metadata = {})],
  ])('stay out when %s', async (_name, arrange) => {
    arrange()
    const request = await requestFor([user('u1', 'what are the rules?')])
    expect(request.messages.join()).not.toContain('Rule one.')
    expect(request.system).not.toContain('rules.pdf')
    expect(h.callTool).not.toHaveBeenCalled()
  })
})
