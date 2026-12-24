/**
 * A chat sends the next request by itself once every tool call of a reply has
 * ended, so a model that never stops calling tools has to be ended by the loop
 * guard. These run the SDK's own chat, because whether the turn ends depends on
 * when it asks to go on.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/toolActivity', () => ({
  recordToolActivity: vi.fn(async () => {}),
  resourceOf: () => '',
  withToolActivity: (_c: unknown, _x: unknown, _s: unknown, route: () => Promise<unknown>) =>
    route(),
}))
vi.mock('@/lib/browserTool', () => ({ closeBrowserSession: vi.fn(async () => {}) }))
vi.mock('@/lib/chat/threadHelpers', () => ({
  isAutoAllowedTool: () => true,
  serverForTool: () => undefined,
}))
vi.mock('@/lib/mcpVariablePrompt', () => ({
  ensureMcpVariables: vi.fn(async () => ({})),
  variablesDeclinedError: () => 'declined',
}))
vi.mock('@/lib/redactToolOutput', () => ({
  redactDeep: async (v: unknown) => v,
  redactText: async (v: string) => v,
}))

import { Chat } from '@ai-sdk/react'
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai'
import { createChatFinishHandler } from '../chatFinishHandler'
import { chatFollowUp, toolLoopAborted } from '@/lib/chatSteering'
import { __testing } from '@/lib/chatLoopGuard'
import { useAppState } from '@/hooks/useAppState'
import type { SessionData } from '@/stores/chat-session-store'
import type { ServiceHub } from '@/services'

const CAP = 40

/** A chat whose model answers with `reply(n)` for its n-th request. */
function chatWith(reply: (n: number) => Record<string, unknown>[]) {
  const toolAbort: { current: AbortController | null } = { current: null }
  const sent: string[] = []
  const sessionData = { tools: [] as unknown[] }
  const transport: ChatTransport<UIMessage> = {
    sendMessages: async ({ messages }) => {
      const n = sent.push(JSON.stringify(messages))
      const chunks = n > CAP ? say('gave up') : reply(n)
      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          for (const c of [{ type: 'start' }, { type: 'start-step' }, ...chunks, { type: 'finish-step' }, { type: 'finish' }])
            controller.enqueue(c as unknown as UIMessageChunk)
          controller.close()
        },
      })
    },
    reconnectToStream: async () => null,
  }
  const chat: Chat<UIMessage> = new Chat<UIMessage>({
    id: 'rejected',
    transport,
    sendAutomaticallyWhen: ({ messages }) =>
      chatFollowUp({
        messages,
        aborted: toolLoopAborted(toolAbort),
        takeSteering: () => [],
        send: () => {},
      }),
    onToolCall: ({ toolCall }) => void sessionData.tools.push(toolCall),
    onFinish: createChatFinishHandler({
      threadId: 'rejected',
      sessionData: sessionData as unknown as SessionData,
      serviceHub: {
        mcp: () => ({ callTool: async () => ({ error: `boom ${id}`, content: [] }) }),
      } as unknown as ServiceHub,
      projectId: undefined,
      getModelSelection: () =>
        ({ selectedModel: undefined, selectedProvider: 'llamacpp' }) as never,
      continueReplaceIdRef: { current: null },
      pendingAssistantParentId: { current: null },
      pendingContinuationRef: { current: null },
      recoverContextLimitRef: { current: null },
      setChatMessagesRef: { current: (update) => { chat.messages = update(chat.messages) } },
      toolCallAbortController: toolAbort,
      toolApprovalPromises: { current: new Map() },
      titleAbortRef: { current: null },
      setContextLimitError: () => {},
      setPendingContinueMessage: () => {},
      resolveAssistantParent: () => null,
      getAddToolOutput: () => chat.addToolOutput,
      addMessage: () => {},
      updateMessage: () => {},
      deleteMessage: () => {},
    }),
  })
  return { chat, sent }
}

let id = 0
const rejected = (errorText: string) => [
  { type: 'tool-input-error', toolCallId: `r${id++}`, toolName: 'git', input: { n: id }, dynamic: true, errorText },
]
const say = (text: string) => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
]

describe('a tool that runs and fails', () => {
  beforeEach(() => {
    __testing.reset()
    useAppState.setState({ mcpToolNames: new Set(['broken_tool']) })
  })

  it.each([1, 3])('ends a model that keeps sending %i such calls after being told to stop', async (calls) => {
    const { chat, sent } = chatWith(() =>
      Array.from({ length: calls }, () => ({
        type: 'tool-input-available',
        toolCallId: `b${id++}`,
        toolName: 'broken_tool',
        input: { n: id },
        dynamic: true,
      }))
    )
    await chat.sendMessage({ text: 'go' })
    let seen = 0
    while (seen !== sent.length) {
      seen = sent.length
      await new Promise((r) => setTimeout(r, 60))
    }
    expect(sent.length).toBeLessThan(CAP)
    expect(sent.at(-1)).toContain('Do not call any tools')
    expect(sent.filter((m) => m.includes('Do not call any tools'))).toHaveLength(1)
    // No call is left running in its card.
    expect(JSON.stringify(chat.messages.at(-1))).not.toContain('input-available')
  })
})

// A tool the chat does not have, or input that does not fit its schema. Such a
// call never reaches the tool loop.
describe('a call the model stream answered itself', () => {
  beforeEach(() => __testing.reset())

  it.each([
    ['a tool that does not exist', () => "Model tried to call unavailable tool 'git'."],
    ['input that never fits', () => `Invalid input for tool git: attempt ${id}`],
  ])('ends a model that keeps sending %s', async (_name, error) => {
    const { chat, sent } = chatWith(() => rejected(error()))
    await chat.sendMessage({ text: 'go' })
    expect(sent.length).toBeLessThan(CAP)
    expect(sent.some((m) => m.includes('Change approach'))).toBe(true)
    // It was told to answer in words before the turn was ended.
    expect(sent.at(-1)).toContain('Do not call any tools')
  })

  it('lets a model that changes course finish', async () => {
    const { chat, sent } = chatWith((n) =>
      n < 4 ? rejected("Model tried to call unavailable tool 'git'.") : say('Here it is.')
    )
    await chat.sendMessage({ text: 'go' })
    expect(sent).toHaveLength(4)
    expect(JSON.stringify(chat.messages.at(-1))).toContain('Here it is.')
  })

  it('starts afresh when the reply is regenerated', async () => {
    let answer = false
    const { chat, sent } = chatWith((n) =>
      answer && n > 1 && sent.at(-1)!.includes('unavailable')
        ? say('Here it is.')
        : rejected("Model tried to call unavailable tool 'git'.")
    )
    await chat.sendMessage({ text: 'go' })
    answer = true
    await chat.regenerate()
    expect(JSON.stringify(chat.messages.at(-1))).toContain('Here it is.')
  })
})
