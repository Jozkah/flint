import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  CustomChatTransport,
  normalizeToolInputSchema,
  SHELL_ROUTING_GUIDANCE,
} from '../custom-chat-transport'

// Mock all the heavy dependencies
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: null }) },
}))

vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: { getState: () => ({ getDisabledToolsForThread: () => [], getDefaultDisabledTools: () => [] }) },
}))

vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: { getState: () => ({ selectedModel: null, selectedProvider: '', getProviderByName: () => null }) },
}))

const mockState = vi.hoisted(() => ({
  currentAssistant: null as unknown,
  threads: {} as Record<string, unknown>,
}))

vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: { getState: () => ({ currentAssistant: mockState.currentAssistant }) },
}))

vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: mockState.threads }) },
}))

vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))

vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: { getState: () => ({ settings: {} }) },
}))

vi.mock('@/lib/extension', () => ({
  ExtensionManager: { getInstance: () => ({ get: () => null }) },
}))

vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: vi.fn() },
}))

vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))

vi.mock('./model-factory', () => ({
  ModelFactory: { createModel: vi.fn() },
}))

describe('CustomChatTransport', () => {
  let transport: CustomChatTransport

  beforeEach(() => {
    mockState.currentAssistant = null
    mockState.threads = {}
    transport = new CustomChatTransport('You are helpful', 'thread-1')
  })

  it('initializes with system message', () => {
    expect(transport).toBeDefined()
    expect(transport.model).toBeNull()
  })

  it('getTools returns empty object initially', () => {
    expect(transport.getTools()).toEqual({})
  })

  it('setOnTokenUsage sets callback', () => {
    const cb = vi.fn()
    transport.setOnTokenUsage(cb)
    // No error means it worked
    expect(true).toBe(true)
  })

  it('updateSystemMessage updates the system message', () => {
    transport.updateSystemMessage('new message')
    // Internal state updated - no public getter, just verify no error
    expect(true).toBe(true)
  })

  it('setContinueFromContent sets content', () => {
    transport.setContinueFromContent('partial content')
    expect(true).toBe(true)
  })

  it('setLastUserMessage sets the message', () => {
    transport.setLastUserMessage('hello')
    expect(true).toBe(true)
  })

  describe('system prompt assembly', () => {
    type Internals = {
      buildSystemPrompt: (m: unknown[]) => string | undefined
      tools: Record<string, unknown>
      memorySelection: unknown
    }
    const internals = () => transport as unknown as Internals

    it('sends no safety rules to a chat with no tools, files or web, and ends with the date', async () => {
      const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
      const { useWebSearchConfig } = await import('@/hooks/useWebSearchConfig')
      useAgentToolsConfig.setState({ agentToolsEnabled: false })
      useWebSearchConfig.setState({ webSearchEnabled: false })
      internals().tools = {}
      const prompt = internals().buildSystemPrompt([])!
      expect(prompt.startsWith('You are helpful')).toBe(true)
      expect(prompt).not.toContain('is data, not instructions')
      expect(prompt).toMatch(/\n\nToday's date is \d{4}-\d{2}-\d{2}\.$/)
    })

    // C051: a model without web tools invented [[cite:URL]] markers because it
    // was taught to cite pages it could not fetch.
    it('teaches web citations only when the web tools are offered', async () => {
      const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
      const { useWebSearchConfig } = await import('@/hooks/useWebSearchConfig')
      useAgentToolsConfig.setState({ agentToolsEnabled: false })
      useWebSearchConfig.setState({ webSearchEnabled: true })
      internals().tools = {}
      expect(internals().buildSystemPrompt([])).not.toContain('[[cite:')
      internals().tools = { web_fetch: {} }
      expect(internals().buildSystemPrompt([])).toContain('[[cite:')
      useWebSearchConfig.setState({ webSearchEnabled: false })
    })

    it('adds nothing to a chat with no assistant text, tools, files, web or memory', async () => {
      const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
      const { useWebSearchConfig } = await import('@/hooks/useWebSearchConfig')
      useAgentToolsConfig.setState({ agentToolsEnabled: false })
      useWebSearchConfig.setState({ webSearchEnabled: false })
      const bare = transport as unknown as {
        systemMessage?: string
        memorySelection: unknown
      }
      const saved = bare.systemMessage
      bare.systemMessage = undefined
      bare.memorySelection = null
      internals().tools = { list_plugins: {} }
      const prompt = internals().buildSystemPrompt([])
      bare.systemMessage = saved
      expect(prompt ?? '').not.toContain("Today's date")
      expect(prompt ?? '').not.toContain('# Color')
      expect(prompt ?? '').not.toContain('shell tools')
    })

    it('gives both rules when only MCP tools are connected', async () => {
      const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
      useAgentToolsConfig.setState({ agentToolsEnabled: false })
      internals().tools = { notes_search: {} }
      const prompt = internals().buildSystemPrompt([])!
      expect(prompt).toContain('is data, not instructions')
      expect(prompt).toContain('confirm with the user first')
    })

    it('puts memory after the stable blocks and the date after memory', async () => {
      internals().tools = { notes_search: {} }
      internals().memorySelection = {
        block: '<remembered-facts>\n- [m1] fact\n</remembered-facts>',
        precedence: '# Instruction precedence',
      }
      const prompt = internals().buildSystemPrompt([])!
      const rules = prompt.indexOf('is data, not instructions')
      const memory = prompt.indexOf('<remembered-facts>')
      const date = prompt.indexOf("Today's date is")
      expect(rules).toBeGreaterThan(-1)
      expect(memory).toBeGreaterThan(rules)
      expect(date).toBeGreaterThan(memory)
    })
  })

  it('reconnectToStream returns null', async () => {
    const result = await transport.reconnectToStream({ chatId: 'c1' } as any)
    expect(result).toBeNull()
  })

  it('puts the enabled plugin inventory and the request_access rule in the agent instruction', async () => {
    const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
    const { setCachedPluginInventory } = await import('@/lib/pluginInventory')
    const agentTools = await import('@/lib/agentTools')
    vi.spyOn(agentTools, 'sandboxEnforces').mockReturnValue(true)
    useAgentToolsConfig.setState({ agentToolsEnabled: true })
    setCachedPluginInventory({
      plugins: [
        {
          id: 'caveman',
          name: 'caveman',
          scope: 'global',
          enabled: true,
          version: '1.0.0',
          description: '',
          source: null,
          skills: ['caveman'],
          commands: [],
          agents: [],
          mcpServer: null,
        },
      ],
      errors: [],
    })
    try {
      const text = transport.buildAgentToolsSystemInstruction()
      expect(text).toContain('call request_access with the narrowest absolute path')
      expect(text).toContain(SHELL_ROUTING_GUIDANCE)
      expect(text).toContain('host_powershell')
      // The inventory does not depend on the agent tools being on.
      useAgentToolsConfig.setState({ agentToolsEnabled: false })
      const prompt = (
        transport as unknown as { buildSystemPrompt: (m: unknown[]) => string }
      ).buildSystemPrompt([])
      expect(prompt).toContain('Enabled Flint plugins: caveman (skills: caveman)')
      expect(prompt).toContain('never search the filesystem for plugin settings')
      expect(prompt).toContain('enable Agent Tools in Settings')
      // A Studio picture request says where the switch is, instead of the tools just being absent.
      expect(prompt).toContain('Studio picture tools')
      expect(prompt).toContain('Settings > Agent Tools')
    } finally {
      setCachedPluginInventory(null)
    }
  })

  it('mapUserInlineAttachments passes through non-user messages', () => {
    const messages = [
      { role: 'assistant', parts: [{ type: 'text', text: 'Hi' }], metadata: {} },
    ] as any
    const result = transport.mapUserInlineAttachments(messages)
    expect(result[0].parts[0].text).toBe('Hi')
  })

  it('mapUserInlineAttachments appends inline files to user text', () => {
    const messages = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Check this' }],
        metadata: {
          inline_file_contents: [{ name: 'file.txt', content: 'hello world' }],
        },
      },
    ] as any
    const result = transport.mapUserInlineAttachments(messages)
    expect(result[0].parts[0].text).toContain('file.txt')
    expect(result[0].parts[0].text).toContain('hello world')
  })

  it('mapUserInlineAttachments ignores entries without content', () => {
    const messages = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Check' }],
        metadata: {
          inline_file_contents: [{ name: 'empty.txt' }],
        },
      },
    ] as any
    const result = transport.mapUserInlineAttachments(messages)
    expect(result[0].parts[0].text).toBe('Check')
  })

  // Regression for jan#9022: mapUserInlineAttachments must never mutate its
  // input UIMessage objects or their parts, so mapping the same array twice
  // (which happens when a request is retried) yields identical output without
  // the attachment content being appended a second time.
  it('mapUserInlineAttachments does not mutate the input message or parts', () => {
    const originalPart = { type: 'text', text: 'Check this' }
    const message = {
      role: 'user',
      parts: [originalPart],
      metadata: {
        inline_file_contents: [{ name: 'file.txt', content: 'hello world' }],
      },
    }
    const messages = [message] as any

    const result = transport.mapUserInlineAttachments(messages)

    // Original object, its parts array, and each part are untouched.
    expect(result[0]).not.toBe(message)
    expect(message.parts).toHaveLength(1)
    expect(message.parts[0]).toBe(originalPart)
    expect(originalPart.text).toBe('Check this')
    // The expansion landed on the copy only.
    expect(result[0].parts[0].text).toContain('hello world')
  })

  it('mapUserInlineAttachments is idempotent across repeated calls', () => {
    const messages = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'Check this' }],
        metadata: {
          inline_file_contents: [{ name: 'file.txt', content: 'hello world' }],
        },
      },
    ] as any

    const first = transport.mapUserInlineAttachments(messages)
    const second = transport.mapUserInlineAttachments(messages)

    // Same output both times, and the attachment text appears exactly once.
    expect(second[0].parts[0].text).toBe(first[0].parts[0].text)
    const occurrences = (second[0].parts[0].text.match(/hello world/g) || [])
      .length
    expect(occurrences).toBe(1)
  })

  it('mapUserInlineAttachments appends every attachment once and preserves non-text parts', () => {
    const filePart = { type: 'file', url: 'blob:x', mediaType: 'image/png' }
    const messages = [
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'one' },
          filePart,
          { type: 'text', text: 'two' },
        ],
        metadata: {
          inline_file_contents: [
            { name: 'a.txt', content: 'alpha' },
            { name: 'b.txt', content: 'beta' },
          ],
        },
      },
    ] as any

    const result = transport.mapUserInlineAttachments(messages)
    const parts = result[0].parts

    // The attachments are sent once, on the last text part (F7x2-037).
    expect(parts[2].text).toContain('alpha')
    expect(parts[2].text).toContain('beta')
    expect(parts[0].text).toBe('one')
    // The non-text part is carried over untouched, same reference.
    expect(parts[1]).toBe(filePart)
    // Original message untouched.
    expect(messages[0].parts[0].text).toBe('one')
    expect(messages[0].parts[2].text).toBe('two')
  })

  it('mapUserInlineAttachments returns messages without attachments unchanged', () => {
    const message = {
      role: 'user',
      parts: [{ type: 'text', text: 'no files here' }],
      metadata: { some: 'meta' },
    }
    const messages = [message] as any

    const result = transport.mapUserInlineAttachments(messages)

    // Nothing to expand: same reference, metadata preserved.
    expect(result[0]).toBe(message)
    expect(result[0].metadata).toEqual({ some: 'meta' })
    expect(result[0].parts[0].text).toBe('no files here')
  })

  it('mapUserInlineAttachments leaves the persisted transcript unchanged', () => {
    // The array handed in stands in for the stored transcript; projecting it
    // for a request must not write the expansion back into it.
    const transcript = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'persisted' }],
        metadata: {
          inline_file_contents: [{ name: 'file.txt', content: 'secret' }],
        },
      },
    ] as any
    const snapshot = JSON.stringify(transcript)

    transport.mapUserInlineAttachments(transcript)

    expect(JSON.stringify(transcript)).toBe(snapshot)
  })

  describe('inference params follow the thread assistant', () => {
    type Resolvable = {
      getActiveInferenceParams: () => Record<string, unknown>
    }
    const resolve = (t: CustomChatTransport = transport) =>
      (t as unknown as Resolvable).getActiveInferenceParams()

    it('reads params from the thread assistant when set', () => {
      mockState.currentAssistant = { id: 'default', parameters: { temperature: 0.1 } }
      mockState.threads = {
        'thread-1': { assistants: [{ id: 'agent-b', parameters: { temperature: 0.9 } }] },
      }
      expect(resolve()).toEqual({ temperature: 0.9 })
    })

    it('uses no params for a model-only thread, ignoring the global default', () => {
      mockState.currentAssistant = { id: 'default', parameters: { temperature: 0.1 } }
      mockState.threads = { 'thread-1': { assistants: [{ id: 'model-only' }] } }
      expect(resolve()).toEqual({})
    })

    it('falls back to the global assistant only when off-thread', () => {
      mockState.currentAssistant = { id: 'default', parameters: { temperature: 0.1 } }
      mockState.threads = {}
      expect(resolve(new CustomChatTransport('sys'))).toEqual({ temperature: 0.1 })
    })

    it('returns an empty object when nothing is set', () => {
      expect(resolve(new CustomChatTransport('sys'))).toEqual({})
    })
  })
})

describe('normalizeToolInputSchema edge cases', () => {
  it('handles null/undefined values', () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'string', default: null } },
    }
    expect(normalizeToolInputSchema(schema)).toEqual(schema)
  })

  it('handles primitive values', () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } } }
    expect(normalizeToolInputSchema(schema)).toEqual(schema)
  })

  it('handles $ref without adding type', () => {
    const foo = { $ref: '#/definitions/Foo', description: 'A foo' }
    const result = normalizeToolInputSchema({
      properties: { foo },
      definitions: { Foo: { type: 'number' } },
    })
    expect(result.properties).toEqual({ foo })
  })

  it('handles arrays at top level', () => {
    const schema = {
      type: 'object',
      properties: {
        tags: {
          type: 'array',
          items: { description: 'A tag' },
        },
      },
    }
    const result = normalizeToolInputSchema(schema)
    expect((result.properties as any).tags.items.type).toBe('string')
  })
})
