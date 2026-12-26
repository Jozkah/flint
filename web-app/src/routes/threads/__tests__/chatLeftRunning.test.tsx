/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A chat goes on when the person looks at something else.
 *
 * The route, the conversation, the AI SDK's chat, the tool loop and every
 * store are the real ones. Only the model's stream, the MCP server and the
 * leaf components are stand-ins, so what is asserted is what a person sees:
 * how many requests go out, which chat is stopped, which question stays.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, type RenderResult } from '@testing-library/react'
import '@testing-library/jest-dom'
import React from 'react'
import type { UIMessage, UIMessageChunk } from 'ai'

type Script = Array<UIMessageChunk[] | 'hangs' | 'waits' | 'silent'>

const h = vi.hoisted(() => ({
  params: { threadId: 'a' },
  scripts: {} as Record<string, unknown[]>,
  sent: [] as Array<{ thread: string; messages: any[]; from: unknown }>,
  /** Lets a 'waits' step go on with the given chunks. */
  release: {} as Record<string, (chunks: any[]) => void>,
  /** Writes these chunks into the reply that is open, and leaves it open. */
  write: {} as Record<string, (chunks: any[]) => void>,
  /** Begins the reply of a 'silent' step, which has not said a thing. */
  begin: {} as Record<string, () => void>,
  /** Sums a conversation up; where nothing is set there is nothing to sum up. */
  compact: null as null | ((signal?: AbortSignal) => Promise<unknown>),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/threads/$threadId' }),
  useParams: () => ({ threadId: h.params.threadId }),
  useSearch: () => ({ threadModel: undefined }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: any) => <a>{children}</a>,
}))

vi.mock('@/lib/routed-chat-transport', () => ({
  RoutedChatTransport: class {
    model = null
    constructor(
      _system: string | undefined,
      private threadId: string
    ) {}
    setMemoryBinding() {}
    updateSystemMessage() {}
    setModelSelectionResolver() {}
    setOnTokenUsage() {}
    private from: unknown
    setContinueFromContent(content: { text: string; reasoning: string }) {
      this.from = content.text || content.reasoning ? content : undefined
    }
    refreshTools() {}
    async updateRagToolsAvailability() {}
    async compactNow(_thread: string, _messages: UIMessage[], signal?: AbortSignal) {
      return h.compact?.(signal) ?? null
    }
    async sideQuestion() {
      return null
    }
    reconnectToStream = async () => null
    async sendMessages({ messages, abortSignal }: { messages: UIMessage[]; abortSignal?: AbortSignal }) {
      const thread = this.threadId
      h.sent.push({ thread, messages: structuredClone(messages), from: this.from })
      this.from = undefined
      const n = h.sent.filter((s) => s.thread === thread).length
      const script = h.scripts[thread] as Script
      const step = script[Math.min(n, script.length) - 1]
      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          const put = (chunks: UIMessageChunk[]) => {
            for (const c of chunks) controller.enqueue(c)
            controller.close()
          }
          if (Array.isArray(step)) return put(step)
          // The time it began with, which puts the empty reply on the page.
          const begin = () => {
            controller.enqueue({ type: 'start', messageMetadata: { createdAt: 1 } })
            controller.enqueue({ type: 'start-step' })
          }
          if (step === 'silent') h.begin[thread] = begin
          else begin()
          // As streamText ends a stopped reply: an abort part, a clean close.
          let over = false
          abortSignal?.addEventListener('abort', () => {
            if (over) return
            over = true
            controller.enqueue({ type: 'abort' })
            controller.close()
          })
          h.write[thread] = (chunks) => chunks.forEach((c) => controller.enqueue(c))
          h.release[thread] = (chunks) => {
            if (over) return
            over = true
            put(chunks)
          }
        },
      })
    }
  },
}))

vi.mock('@/containers/HeaderPage', () => ({ default: ({ children }: any) => <div>{children}</div> }))
vi.mock('@/containers/DropdownModelProvider', () => ({ default: () => null }))
vi.mock('@/containers/ChatInput', () => ({
  default: ({ onSubmit, onStop, chatStatus }: any) => (
    <div>
      <span data-testid="status">{chatStatus}</span>
      <button data-testid="send" onClick={() => onSubmit('look it up', undefined)} />
      <button data-testid="stop" onClick={() => onStop()} />
    </div>
  ),
}))
vi.mock('@/containers/MessageItem', () => ({
  MessageItem: ({ message, actions }: any) => (
    <>
      <div data-testid={`message-${message.role}`} data-stopped={!!message.metadata?.stopped}>
        {message.parts.map((p: any) => p.text ?? '').join('')}
      </div>
      {message.role === 'assistant' && (
        <button data-testid="continue" onClick={() => actions.onContinue?.(message.id)} />
      )}
    </>
  ),
}))
vi.mock('@/components/ai-elements/conversation', () => ({
  Conversation: ({ children }: any) => <div>{children}</div>,
  ConversationContent: ({ children }: any) => <div>{children}</div>,
  ConversationScrollButton: () => null,
  ConversationLoadEarlier: () => null,
}))
vi.mock('@/components/PromptProgress', () => ({ PromptProgress: () => null }))
vi.mock('@/containers/WhatJanIsUsing', () => ({
  WhatJanIsUsing: () => null,
  WhatJanIsUsingToggle: () => null,
  WhatJanIsUsingPanel: () => null,
}))
vi.mock('@/containers/TemporaryChatBanner', () => ({ TemporaryChatBanner: () => null }))
vi.mock('@/containers/MemoryProposalCard', () => ({ MemoryProposalList: () => null }))
vi.mock('@/hooks/useMemoryProposals', () => ({
  useMemoryProposals: () => ({ proposals: [], location: undefined, reload: vi.fn(), onResolved: vi.fn() }),
}))
vi.mock('@/hooks/useTools', () => ({ useTools: vi.fn() }))
vi.mock('@/lib/thread-title-summarizer', () => ({
  generateThreadTitle: vi.fn().mockResolvedValue(undefined),
}))
// The backend's credential check: a tool result it cannot vouch for is withheld.
vi.mock('@janhq/tauri-plugin-agent-tools-api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  secretsRedact: async (text: string) => text,
}))

import { Route } from '../$threadId'
import { getServiceHub } from '@/hooks/useServiceHub'
import { useAppState } from '@/hooks/useAppState'
import { useChatSessions } from '@/stores/chat-session-store'
import { useMessages } from '@/hooks/useMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useThreads } from '@/hooks/useThreads'
import { useTemporaryChat } from '@/hooks/useTemporaryChat'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import { useToolApproval } from '@/hooks/useToolApproval'
import { allApprovalRequests, useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { __testing as chatLoopGuard } from '@/lib/chatLoopGuard'
import { useMessageErrors } from '@/stores/message-errors'
import { useMessageQueue } from '@/stores/message-queue-store'

const finish = (finishReason: string, usage?: Record<string, number>): UIMessageChunk[] => [
  { type: 'finish-step' },
  { type: 'finish', messageMetadata: { finishReason, ...(usage ? { usage } : {}) } },
]
const calls = (toolCallId: string): UIMessageChunk[] => [
  { type: 'start' },
  { type: 'start-step' },
  { type: 'tool-input-available', toolCallId, toolName: 'lookup', input: { q: toolCallId } },
  ...finish('tool-calls'),
]
const text = (words: string): UIMessageChunk[] => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: words },
  { type: 'text-end', id: 't' },
]
const says = (words: string): UIMessageChunk[] => [
  { type: 'start' },
  { type: 'start-step' },
  ...text(words),
  ...finish('stop'),
]

/** The MCP calls under way, by the question they were asked with. */
let running: Record<string, { done: (result: unknown) => void; args: any }>
const mcp = {
  callTool: vi.fn((args: any) => {
    return new Promise((done) => {
      running[args.arguments.q] = { done, args }
    })
  }),
  cancelToolCall: vi.fn().mockResolvedValue(undefined),
  trustedServers: vi.fn().mockResolvedValue([]),
  serverFingerprints: vi.fn().mockResolvedValue({}),
  allowOnceForServer: vi.fn().mockResolvedValue('ticket'),
}

const model = (id: string, window: number, max = window) => ({
  id,
  capabilities: ['tools'],
  settings: { ctx_len: { controller_props: { value: window, max } } },
})

const Page = () => {
  const Component = Route.component as React.ComponentType
  return <Component />
}
let view: RenderResult | undefined
/** Opens a chat: from another page, or straight from the chat in view. */
const open = async (threadId: string) => {
  h.params.threadId = threadId
  await act(async () => {
    if (view) view.rerender(<Page />)
    else view = render(<Page />)
  })
}
/** Looks at another page of the app: Settings, Cowork, Rooms. */
const leave = async () => {
  await act(async () => view?.unmount())
  view = undefined
}
const press = async (button: 'send' | 'stop' | 'continue') => {
  await act(async () => screen.getByTestId(button).click())
}
const requests = (thread: string) => h.sent.filter((s) => s.thread === thread).length
const toolRuns = (q: string) => waitFor(() => expect(running[q]).toBeDefined())
const toolAnswers = async (q: string, words = `answer to ${q}`) => {
  await act(async () => running[q].done({ error: '', content: [{ type: 'text', text: words }] }))
}
const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 150))))
const statusOf = (thread: string) => useChatSessions.getState().sessions[thread]?.chat.status

const hub = getServiceHub() as unknown as Record<string, () => Record<string, unknown>>
const real = { mcp: hub.mcp, messages: hub.messages, threads: hub.threads, models: hub.models }

beforeEach(() => {
  chatLoopGuard.reset()
  running = {}
  h.sent.length = 0
  h.scripts = {}
  h.release = {}
  h.compact = null
  hub.mcp = () => mcp
  // The disk: what is written is there when it is read back.
  const disk = { threads: [] as any[], messages: [] as any[] }
  const write = (list: any[]) => async (item: any) => {
    list.push(item)
    return item
  }
  hub.messages = () => ({
    ...real.messages(),
    fetchMessages: async (id: string) => disk.messages.filter((m) => m.thread_id === id),
    createMessage: write(disk.messages),
    modifyMessage: async (m: unknown) => m,
  })
  hub.threads = () => ({
    ...real.threads(),
    fetchThreads: async () => disk.threads,
    createThread: write(disk.threads),
    deleteThread: async () => {},
  })
  useAppState.setState({
    mcpToolNames: new Set(['lookup']),
    ragToolNames: new Set(),
    tools: [{ name: 'lookup', server: 'notes' }] as any,
    busyThreads: {},
  })
  useToolApproval.setState({ allowAllMCPPermissions: true } as any)
  useToolApprovalRequests.setState({ pending: {}, queued: {} })
  useMessageErrors.setState({ errors: {} })
  useMessages.setState({ messages: {} } as any)
  useModelProvider.setState({
    providers: [
      { provider: 'small', active: true, models: [model('small-1', 8_192)], settings: [] },
      { provider: 'large', active: true, models: [model('large-1', 262_144)], settings: [] },
    ] as any,
    selectedProvider: 'small',
    selectedModel: model('small-1', 8_192) as any,
  })
  const thread = (id: string, provider: string, m: string) => ({
    id,
    title: `Chat ${id}`,
    metadata: {},
    assistants: [],
    model: { id: m, provider },
    updated: 1,
  })
  useThreads.setState({
    threads: {
      a: thread('a', 'small', 'small-1'),
      b: thread('b', 'large', 'large-1'),
      [TEMPORARY_CHAT_ID]: thread(TEMPORARY_CHAT_ID, 'small', 'small-1'),
    } as any,
    currentThreadId: undefined,
  })
})

afterEach(async () => {
  await leave()
  useChatSessions.getState().clearSessions()
  Object.assign(hub, real)
})

describe('a chat that was left while it worked', () => {
  it('stops for good when it is opened again and stopped', async () => {
    h.scripts.a = [calls('c1'), 'hangs']
    await open('a')
    await press('send')
    await toolRuns('c1')
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))

    await leave()
    await open('a')
    await press('stop')
    await settled()

    expect(statusOf('a')).toBe('ready')
    expect(requests('a')).toBe(2)
  })

  it('finishes the tool it was running and answers', async () => {
    h.scripts.a = [calls('c1'), says('Here is what I found.')]
    await open('a')
    await press('send')
    await toolRuns('c1')

    await leave()
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))

    await open('a')
    await waitFor(() =>
      expect(screen.getByTestId('message-assistant')).toHaveTextContent('Here is what I found.')
    )
    expect(JSON.stringify(h.sent[1].messages)).toContain('answer to c1')
  })

  it('goes on when another chat is opened instead of another page', async () => {
    h.scripts.a = [calls('c1'), says('Here is what I found.')]
    h.scripts.b = [says('Hello.')]
    await open('a')
    await press('send')
    await toolRuns('c1')

    await open('b')
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))
    expect(requests('b')).toBe(0)
  })

  it('has its running tool stopped by Stop once it is opened again', async () => {
    h.scripts.a = [calls('c1'), says('Not sent.')]
    await open('a')
    await press('send')
    await toolRuns('c1')

    await leave()
    await open('a')
    await press('stop')
    expect(mcp.cancelToolCall).toHaveBeenCalled()
    await toolAnswers('c1')
    await settled()

    expect(requests('a')).toBe(1)
    expect(useAppState.getState().busyThreads.a).toBeFalsy()
  })

  it('keeps the question it asked, to be answered on return', async () => {
    useToolApproval.setState({ allowAllMCPPermissions: false } as any)
    h.scripts.a = [calls('c1'), says('Done.')]
    await open('a')
    await press('send')
    const asked = () => allApprovalRequests(useToolApprovalRequests.getState())
    await waitFor(() => expect(asked()).toHaveLength(1))

    await leave()
    await settled()
    expect(asked()).toHaveLength(1)

    await open('a')
    await act(async () => {
      const [ask] = asked()
      useToolApprovalRequests.getState().resolveApproval(ask.toolCallId, 'allow-once', ask.requestId)
    })
    await toolRuns('c1')
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))
  })

  it('goes on with the larger context it was given', async () => {
    hub.models = () => ({ ...real.models(), updateModelSettings: async () => {} })
    // Only the app's own engine can be given a larger window.
    const local = model('local-1', 8_192, 32_768)
    useModelProvider.setState({
      providers: [{ provider: 'llamacpp', active: true, models: [local], settings: [] }] as any,
      selectedProvider: 'llamacpp',
      selectedModel: local as any,
    })
    useThreads.getState().updateThread('a', { model: { id: 'local-1', provider: 'llamacpp' } } as any)
    h.scripts.a = [
      [
        { type: 'start' },
        { type: 'start-step' },
        ...text('The first half'),
        ...finish('length', { inputTokens: 8_000, outputTokens: 192 }),
      ],
      says('and the rest.'),
    ]
    await open('a')
    await press('send')
    const larger = await screen.findByText(/increaseContextSize|Increase Context Size/i)
    await act(async () => larger.click())
    await leave()

    // It gives the model a moment to be unloaded before it asks again.
    await waitFor(() => expect(requests('a')).toBe(2), { timeout: 3_000 })
  })

  it('says that the window grows while the reply waits for it', async () => {
    hub.models = () => ({ ...real.models(), updateModelSettings: async () => {} })
    const local = model('local-1', 8_192, 32_768)
    useModelProvider.setState({
      providers: [{ provider: 'llamacpp', active: true, models: [local], settings: [] }] as any,
      selectedProvider: 'llamacpp',
      selectedModel: local as any,
    })
    useThreads.getState().updateThread('a', { model: { id: 'local-1', provider: 'llamacpp' } } as any)
    h.scripts.a = [
      [
        { type: 'start' },
        { type: 'start-step' },
        ...text('The first half'),
        ...finish('length', { inputTokens: 8_000, outputTokens: 192 }),
      ],
      'silent',
    ]
    await open('a')
    await press('send')
    const larger = await screen.findByText(/increaseContextSize|Increase Context Size/i)
    await act(async () => larger.click())
    await waitFor(() => expect(requests('a')).toBe(2), { timeout: 3_000 })
    const growing = /growing the mind|growingTheMind/i
    expect(screen.getByText(growing)).toBeInTheDocument()
    expect(screen.getByTestId('message-assistant')).toHaveTextContent('The first half')
    // Stopped, it is over.
    await press('stop')
    await waitFor(() => expect(statusOf('a')).toBe('ready'))
    expect(screen.queryByText(growing)).toBeNull()
  })

  it('is over once it is deleted', async () => {
    h.scripts.a = [calls('c1'), says('Not sent.')]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await leave()

    await act(async () => useThreads.getState().deleteThread('a'))
    await toolAnswers('c1')
    await settled()

    expect(requests('a')).toBe(1)
  })
})

describe('two chats at once', () => {
  it('Stop stops the chat in view, whatever the other one did meanwhile', async () => {
    h.scripts.a = ['waits']
    h.scripts.b = [calls('c2'), says('Not sent.')]
    await open('a')
    await press('send')
    await open('b')
    await press('send')
    await toolRuns('c2')

    // The first chat's reply arrives in the background.
    await act(async () => h.release.a([...text('Done.'), ...finish('stop')]))
    await press('stop')
    await toolAnswers('c2')
    await settled()

    expect(requests('b')).toBe(1)
  })

  it('a chat that fills its window in the background leaves the other one running', async () => {
    h.scripts.a = ['waits']
    h.scripts.b = ['hangs']
    await open('a')
    await press('send')
    await open('b')
    await press('send')
    await waitFor(() => expect(requests('b')).toBe(1))

    await act(async () =>
      h.release.a([...text('A long'), ...finish('length', { inputTokens: 8_000, outputTokens: 192 })])
    )
    await settled()

    expect(statusOf('b')).not.toBe('ready')
    // The chat it happened to says so when it is opened.
    const [question] = useMessages.getState().getMessages('a')
    expect(question.metadata).toMatchObject({ contextError: expect.any(String) })
  })

  it('a reply belongs to the question of its own chat', async () => {
    // A chat with versions links each reply to the message it answers.
    const stored = (id: string, role: string, parentId: string | null) => ({
      id,
      role,
      thread_id: 'a',
      content: [{ type: 'text', text: { value: id, annotations: [] } }],
      metadata: { parentId },
      created_at: 1,
    })
    useMessages.setState({
      messages: { a: [stored('q1', 'user', null), stored('r1', 'assistant', 'q1'), stored('r2', 'assistant', 'q1')] },
    } as any)
    h.scripts.a = ['waits']
    h.scripts.b = [says('Hello.')]
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    await open('b')
    await press('send')
    const ofB = () => useMessages.getState().getMessages('b')
    const reply = () => ofB().find((m) => m.role === 'assistant')
    await waitFor(() => expect(reply()).toBeDefined())

    const parent = (reply()?.metadata as any)?.parentId ?? null
    expect(parent === null || ofB().some((m) => m.id === parent)).toBe(true)
  })

  it('a chat in the background reads a tool result at the size its own model holds', async () => {
    h.scripts.a = ['waits', says('Done.')]
    h.scripts.b = [says('Hello.')]
    await open('a')
    await press('send')
    await open('b')
    // Opening the other chat moves the picker to its model.
    act(() => useModelProvider.getState().selectModelProvider('large', 'large-1'))

    await act(async () => h.release.a(calls('c1').slice(2)))
    await toolRuns('c1')
    const cap = running.c1.args.maxOutputChars
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))

    // About a quarter of 8,192 tokens at most, never of the other's 262,144.
    expect(cap).toBeLessThan(40_000)
  })
})

describe('a temporary chat let go of while it works', () => {
  const temporary = TEMPORARY_CHAT_ID
  beforeEach(() => useTemporaryChat.setState({ busy: false, leaving: false }))

  it('is thrown away with the question it asked', async () => {
    useToolApproval.setState({ allowAllMCPPermissions: false } as any)
    h.scripts[temporary] = [calls('c1'), says('Not sent.')]
    await open(temporary)
    await press('send')
    await waitFor(() =>
      expect(allApprovalRequests(useToolApprovalRequests.getState())).toHaveLength(1)
    )

    let result: { ok: boolean } | undefined
    await act(async () => void (result = await useTemporaryChat.getState().discard()))

    expect(result).toEqual({ ok: true })
    expect(allApprovalRequests(useToolApprovalRequests.getState())).toHaveLength(0)
    expect(requests(temporary)).toBe(1)
  })

  it('is kept with the part of the reply it had written', async () => {
    h.scripts[temporary] = ['hangs']
    await open(temporary)
    await press('send')
    await waitFor(() => expect(requests(temporary)).toBe(1))
    await act(async () => h.write[temporary](text('As far as this')))

    let result: any
    await act(async () => void (result = await useTemporaryChat.getState().keep()))

    expect(result).toMatchObject({ ok: true })
    const kept = useMessages.getState().getMessages(result.threadId)
    expect(JSON.stringify(kept)).toContain('As far as this')
  })
})

describe('a reply that fills the window', () => {
  const full = finish('length', { inputTokens: 5_000, outputTokens: 3_192 })
  const part = (words: string): UIMessageChunk => ({ type: 'text-delta', id: 't', delta: words })
  beforeEach(() => {
    h.compact = async () => ({ record: { at: 1 } })
  })

  it('goes on from all it wrote after the chat was left', async () => {
    h.scripts.a = ['waits', 'hangs']
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    await act(async () => h.write.a([{ type: 'text-start', id: 't' }, part('The first half.')]))
    await leave()
    await act(async () => h.release.a([part(' The second half.'), { type: 'text-end', id: 't' }, ...full]))
    await waitFor(() => expect(requests('a')).toBe(2))
    expect(h.sent[1].from).toEqual({ text: 'The first half. The second half.', reasoning: '' })
    await settled()
    expect(useAppState.getState().busyThreads.a).toBeFalsy()
  })

  it('goes on after the chat was left before its first word', async () => {
    h.scripts.a = ['silent', says(' And the end.')]
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    await leave()
    await act(async () => {
      h.begin.a()
      h.release.a([...text('All of it.'), ...full])
    })
    await waitFor(() => expect(requests('a')).toBe(2))
    expect(h.sent[1].from).toEqual({ text: 'All of it.', reasoning: '' })
  })

  it('does not run a tool again that ran after the chat was left', async () => {
    h.scripts.a = [calls('c1'), 'waits', [{ type: 'start' }, { type: 'start-step' }, ...text('So far'), ...full], says(' and done.')]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))
    await leave()
    await act(async () => h.release.a(calls('c2').slice(2)))
    await toolRuns('c2')
    await toolAnswers('c2')
    await waitFor(() => expect(requests('a')).toBe(4))
    expect(JSON.stringify(h.sent[3].messages)).toContain('answer to c2')
    expect(h.sent[3].from).toEqual({ text: 'So far', reasoning: '' })
  })

  it('goes on before what was queued meanwhile is sent', async () => {
    let summed = (_: unknown) => {}
    h.compact = () => new Promise((done) => (summed = done))
    h.scripts.a = ['waits', says(' And the end.'), says('To the other one.')]
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    act(() => useMessageQueue.getState().enqueue('a', { id: 'q', text: 'one more', createdAt: 1 }))
    await act(async () => h.release.a([...text('The first half.'), ...full]))
    await settled()
    expect(requests('a')).toBe(1)
    await act(async () => summed({ record: { at: 1 } }))
    await waitFor(() => expect(requests('a')).toBe(3))
    expect(h.sent[1].from).toEqual({ text: 'The first half.', reasoning: '' })
    expect(JSON.stringify(h.sent[2].messages.at(-1))).toContain('one more')
    expect(JSON.stringify(h.sent[2].messages)).toContain('And the end.')
  })
})

describe('the summary a full window needs', () => {
  it('is over with Stop, and the reply is kept as it is', async () => {
    let signal: AbortSignal | undefined
    h.compact = (stop) =>
      new Promise((_, fail) => {
        signal = stop
        stop?.addEventListener('abort', () => fail(new Error('stopped')))
      })
    h.scripts.a = [
      [{ type: 'start' }, { type: 'start-step' }, ...text('The first half.'), ...finish('length', { inputTokens: 5_000, outputTokens: 3_192 })],
      says('Never.'),
    ]
    await open('a')
    await press('send')
    await waitFor(() => expect(signal).toBeDefined())
    expect(useAppState.getState().busyThreads.a).toBe(true)
    await press('stop')
    await settled()
    expect(signal!.aborted).toBe(true)
    expect(requests('a')).toBe(1)
    expect(useAppState.getState().busyThreads.a).toBeFalsy()
    expect(screen.getByTestId('message-assistant')).toHaveTextContent('The first half.')
    expect(screen.getByTestId('message-assistant')).toHaveAttribute('data-stopped', 'true')
  })
})

describe('a reply that is continued', () => {
  const written = (words: string) =>
    act(async () => h.write.a(text(words).slice(0, 2)))
  const reply = () => screen.getByTestId('message-assistant')
  /** The reply as it is when the chat is opened again. */
  const kept = () => {
    const { content, metadata } = useMessages.getState().getMessages('a').at(-1)!
    return { words: JSON.stringify(content), metadata }
  }

  it('goes on after the tools it had run, from what it had written since', async () => {
    h.scripts.a = [calls('c1'), 'hangs', says(' lit at dusk.')]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await toolAnswers('c1')
    await waitFor(() => expect(requests('a')).toBe(2))
    await written('The lamp was')
    await press('stop')
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'true'))

    await press('continue')
    await waitFor(() => expect(requests('a')).toBe(3))
    // Without the results the model makes the rest up, or runs the tool again.
    const { messages, from } = h.sent[2]
    expect(JSON.stringify(messages)).toContain('answer to c1')
    expect(JSON.stringify(messages)).not.toContain('The lamp was')
    expect(from).toEqual({ text: 'The lamp was', reasoning: '' })
    expect(mcp.callTool).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(statusOf('a')).toBe('ready'))
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'false'))
  })

  it('gives the answer its tools were run for, when it ended without one', async () => {
    // The chat asks again by itself, and gets nothing again.
    h.scripts.a = [calls('c1'), [{ type: 'start' }, { type: 'start-step' }, ...finish('stop')]]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await toolAnswers('c1')
    await settled()
    const asked = requests('a')

    h.scripts.a = [says('Here is what I found.')]
    await press('continue')
    await waitFor(() => expect(reply()).toHaveTextContent('Here is what I found.'))
    expect(requests('a')).toBe(asked + 1)
    expect(JSON.stringify(h.sent[asked].messages)).toContain('answer to c1')
    expect(h.sent[asked].from).toBeUndefined()
    expect(mcp.callTool).toHaveBeenCalledTimes(1)
  })

  const fails: UIMessageChunk[] = [
    { type: 'start' },
    { type: 'start-step' },
    { type: 'error', errorText: 'The server is overloaded' },
  ]

  it('goes on after its tools when the request that followed them failed', async () => {
    h.scripts.a = [calls('c1'), fails, says('Here is what I found.')]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await toolAnswers('c1')
    await waitFor(() => expect(statusOf('a')).toBe('error'))
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'true'))

    await press('continue')
    await waitFor(() => expect(reply()).toHaveTextContent('Here is what I found.'))
    expect(JSON.stringify(h.sent[2].messages)).toContain('answer to c1')
    expect(mcp.callTool).toHaveBeenCalledTimes(1)
    expect(reply()).toHaveAttribute('data-stopped', 'false')
    expect(useMessageErrors.getState().errors).toEqual({})
    expect(kept().words).toContain('Here is what I found.')
    expect(kept().metadata).not.toHaveProperty('stopped')
    expect(kept().metadata).not.toHaveProperty('error')
  })

  it('is whole again when its tools carried it past the failure', async () => {
    // The call was complete, so it runs, and its result asks for the rest.
    h.scripts.a = [[...calls('c1').slice(0, 3), fails[2]], says('Here is what I found.')]
    await open('a')
    await press('send')
    await toolRuns('c1')
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'true'))
    await toolAnswers('c1')
    await waitFor(() => expect(reply()).toHaveTextContent('Here is what I found.'))
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'false'))
    expect(kept().words).toContain('Here is what I found.')
    expect(kept().metadata).not.toHaveProperty('error')
  })

  it('is asked for again when it was stopped before its first word', async () => {
    h.scripts.a = ['hangs', says('Hello.')]
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    await press('stop')
    // The person stopped it: that is not the model giving an empty reply.
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'true'))

    await press('continue')
    await waitFor(() => expect(reply()).toHaveTextContent('Hello.'))
    expect(h.sent[1].from).toBeUndefined()
  })

  it('goes on from its text when no tool had run', async () => {
    h.scripts.a = ['hangs', says(' lit at dusk.')]
    await open('a')
    await press('send')
    await waitFor(() => expect(requests('a')).toBe(1))
    await written('The lamp was')
    await press('stop')
    await waitFor(() => expect(reply()).toHaveAttribute('data-stopped', 'true'))

    await press('continue')
    await waitFor(() => expect(requests('a')).toBe(2))
    expect(h.sent[1].from).toEqual({ text: 'The lamp was', reasoning: '' })
  })

  it('stays on the page until the model goes on with it', async () => {
    for (const tools of [false, true]) {
      h.sent.length = 0
      h.scripts.a = [...(tools ? [calls('c2')] : []), 'hangs', 'silent']
      await open('a')
      await press('send')
      if (tools) {
        await toolRuns('c2')
        await toolAnswers('c2')
      }
      const asked = h.scripts.a.length - 1
      await waitFor(() => expect(requests('a')).toBe(asked))
      await written('The lamp was')
      await press('stop')
      const last = () => screen.getAllByTestId('message-assistant').at(-1)!
      await waitFor(() => expect(last()).toHaveAttribute('data-stopped', 'true'))
      const replies = screen.getAllByTestId('message-assistant').length

      await act(async () => screen.getAllByTestId('continue').at(-1)!.click())
      await waitFor(() => expect(requests('a')).toBe(asked + 1))
      expect(statusOf('a')).toBe('submitted')
      expect(last()).toHaveTextContent('The lamp was')
      expect(screen.getAllByTestId('message-assistant')).toHaveLength(replies)
      // Only a window being made larger is said to be.
      expect(screen.queryByText(/growing the mind|growingTheMind/i)).toBeNull()

      // A request that is on its way opens an empty reply, long before a word.
      await act(async () => h.begin.a())
      await waitFor(() => expect(statusOf('a')).toBe('streaming'))
      expect(last()).toHaveTextContent('The lamp was')
      expect(screen.getAllByTestId('message-assistant')).toHaveLength(replies)
      // The model may think first.
      const think = (delta: string): UIMessageChunk => ({ type: 'reasoning-delta', id: 'r', delta })
      await act(async () => h.write.a([{ type: 'reasoning-start', id: 'r' }, think('Dusk. ')]))
      await waitFor(() => expect(last()).toHaveTextContent('Dusk. The lamp was'))

      // Its text takes the place of the old, which it begins with.
      await written('The lamp was lit')
      await waitFor(() => expect(last()).toHaveTextContent(/^(\S+ )?Dusk\. The lamp was lit$/))
      expect(screen.getAllByTestId('message-assistant')).toHaveLength(replies)
      await press('stop')
      await waitFor(() => expect(statusOf('a')).toBe('ready'))
      await leave()
    }
  })
})
