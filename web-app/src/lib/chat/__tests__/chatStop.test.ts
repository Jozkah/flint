import { describe, it, expect, vi, beforeEach } from 'vitest'

// The parts of the tool loop that reach the desktop backend.
vi.mock('@/lib/toolActivity', () => ({
  recordToolActivity: vi.fn(async () => {}),
  resourceOf: () => '',
  withToolActivity: (
    _call: unknown,
    _ctx: unknown,
    _signal: unknown,
    route: () => Promise<unknown>
  ) => route(),
}))
vi.mock('@/lib/browserTool', () => ({ closeBrowserSession: vi.fn(async () => {}) }))
vi.mock('@/lib/mcpVariablePrompt', () => ({
  ensureMcpVariables: vi.fn(async () => ({})),
  variablesDeclinedError: () => 'declined',
}))
vi.mock('@/lib/chat/threadHelpers', () => ({
  isAutoAllowedTool: () => false,
  serverForTool: () => undefined,
}))
vi.mock('@/lib/chatLoopGuard', () => ({
  beginChatStep: () => 1,
  chatLoopStop: () => null,
  chatTurnId: () => 'turn',
  noteChatToolCall: () => {},
}))
vi.mock('@/lib/redactToolOutput', () => ({
  redactDeep: async (v: unknown) => v,
  redactText: async (v: string) => v,
}))

import { Chat } from '@ai-sdk/react'
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai'
import { untilAborted } from '../untilAborted'
import { runChatToolLoop } from '../chatToolLoop'
import { createChatFinishHandler } from '../chatFinishHandler'
import { stopChatTurn } from '@/lib/chatSteering'
import { learnServerLimit } from '@/lib/runningWindow'
import { useAppState } from '@/hooks/useAppState'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import type { SessionData } from '@/stores/chat-session-store'
import type { ServiceHub } from '@/services'

const chunk = (c: Record<string, unknown>) => c as unknown as UIMessageChunk
const never = <T,>() => new Promise<T>(() => {})
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('untilAborted', () => {
  it('rejects with an AbortError the moment the signal aborts', async () => {
    const controller = new AbortController()
    const wait = untilAborted(never<number>(), controller.signal)
    controller.abort()
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('hands a result that arrives after the stop to onLate', async () => {
    const controller = new AbortController()
    let finish!: (v: string) => void
    const work = new Promise<string>((r) => (finish = r))
    const late = vi.fn()
    const wait = untilAborted(work, controller.signal, late)
    controller.abort()
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' })
    finish('stream')
    await tick()
    expect(late).toHaveBeenCalledWith('stream')
  })

  it('passes the result through when nothing stops it', async () => {
    const controller = new AbortController()
    await expect(untilAborted(Promise.resolve(7), controller.signal)).resolves.toBe(7)
  })
})

describe('Stop mid-stream', () => {
  it('keeps the streamed text and does not run the tool calls it had written', async () => {
    const toolAbort: { current: AbortController | null } = { current: null }
    const sessionData = { tools: [] as Array<{ toolCallId: string; toolName: string }> }
    const toolApprovalPromises = { current: new Map<string, Promise<boolean>>() }
    let requests = 0
    const transport: ChatTransport<UIMessage> = {
      sendMessages: async ({ abortSignal }) => {
        requests++
        return new ReadableStream<UIMessageChunk>({
          start(controller) {
            controller.enqueue(chunk({ type: 'start' }))
            controller.enqueue(chunk({ type: 'start-step' }))
            controller.enqueue(chunk({ type: 'text-start', id: 't' }))
            controller.enqueue(chunk({ type: 'text-delta', id: 't', delta: 'Reading it' }))
            controller.enqueue(chunk({ type: 'text-end', id: 't' }))
            controller.enqueue(
              chunk({
                type: 'tool-input-available',
                toolCallId: 'c1',
                toolName: 'write_file',
                input: { path: 'a' },
              })
            )
            // The model keeps going (a second call still being written) when
            // Stop lands; streamText ends a stopped stream like this.
            abortSignal?.addEventListener('abort', () => {
              controller.enqueue(chunk({ type: 'abort' }))
              controller.close()
            })
          },
        })
      },
      reconnectToStream: async () => null,
    }
    const ran = vi.fn()
    const addMessage = vi.fn()
    const chat = new Chat<UIMessage>({
      id: 'stream',
      transport,
      sendAutomaticallyWhen: () => !toolAbort.current?.signal.aborted,
      onToolCall: ({ toolCall }) => {
        sessionData.tools.push(toolCall as never)
        toolApprovalPromises.current.set(toolCall.toolCallId, never())
      },
      // The conversation's real onFinish.
      onFinish: createChatFinishHandler({
        threadId: 'stream',
        sessionData: sessionData as unknown as SessionData,
        serviceHub: {} as ServiceHub,
        projectId: undefined,
        getModelSelection: () =>
          ({ selectedModel: undefined, selectedProvider: 'llamacpp' }) as never,
        continueReplaceIdRef: { current: null },
        pendingAssistantParentId: { current: null },
        recoverContextLimitRef: { current: null },
        setChatMessagesRef: { current: null },
        toolCallAbortController: toolAbort,
        toolApprovalPromises,
        titleAbortRef: { current: null },
        setContextLimitError: () => {},
        resolveAssistantParent: () => null,
        getAddToolOutput: () => ran,
        addMessage,
        updateMessage: () => {},
        deleteMessage: () => {},
      }),
    })
    const sent = chat.sendMessage({ text: 'write it' })
    await vi.waitFor(() => expect(chat.status).toBe('streaming'))
    await chat.stop()
    await sent
    expect(chat.status).toBe('ready')
    expect(ran).not.toHaveBeenCalled()
    // The tool loop never started, so the thread is not left busy.
    expect(useAppState.getState().busyThreads['stream']).toBeFalsy()
    expect(toolAbort.current?.signal.aborted).toBe(true)
    // What was streamed is saved, marked stopped.
    expect(addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ stopped: true }) })
    )
    expect(sessionData.tools).toEqual([])
    expect(toolApprovalPromises.current.size).toBe(0)
    expect(requests).toBe(1)
    const reply = chat.messages[chat.messages.length - 1]
    expect(
      reply.parts.some((p) => p.type === 'text' && (p as { text: string }).text === 'Reading it')
    ).toBe(true)
  })
})

describe('A reply that ends where the window does', () => {
  it('goes on in a shorter conversation, though nobody had named that window', async () => {
    const base_url = 'https://llm-host/v1'
    useModelProvider.setState({ providers: [{ provider: 'gateway', base_url, models: [] }] as never })
    const recover = vi.fn(async () => true)
    const persisted = vi.fn()
    const finish = createChatFinishHandler({
      threadId: 'full',
      sessionData: { tools: [] } as unknown as SessionData,
      serviceHub: {} as ServiceHub,
      projectId: undefined,
      getModelSelection: () =>
        ({ selectedModel: { id: 'house-model' }, selectedProvider: 'gateway' }) as never,
      continueReplaceIdRef: { current: null },
      pendingAssistantParentId: { current: null },
      recoverContextLimitRef: { current: recover },
      setChatMessagesRef: { current: null },
      toolCallAbortController: { current: null },
      toolApprovalPromises: { current: new Map() },
      titleAbortRef: { current: null },
      setContextLimitError: () => {},
      resolveAssistantParent: () => null,
      getAddToolOutput: () => vi.fn(),
      addMessage: persisted,
      updateMessage: () => {},
      deleteMessage: () => {},
    })
    const reply = {
      id: 'r1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'The first of the' }],
      metadata: { finishReason: 'length', usage: { inputTokens: 16_061, outputTokens: 323 } },
    } as UIMessage
    const ended = () =>
      finish({ message: reply, messages: [reply], isAbort: false, isError: false, isDisconnect: false } as never)

    ended()
    expect(recover).not.toHaveBeenCalled()
    expect(persisted).toHaveBeenCalledTimes(1)

    // The layer below tells a full window by what was read and written.
    learnServerLimit(
      { provider: 'gateway', baseUrl: base_url, model: 'house-model' },
      { contextTokens: 16_384, requestTokens: null, via: 'full-window' }
    )
    ended()
    expect(recover).toHaveBeenCalledWith(reply)
    await tick()
    expect(persisted).toHaveBeenCalledTimes(1)
  })
})

function loopDeps(
  threadId: string,
  mcp: { callTool: () => Promise<unknown>; cancelToolCall: (t: string) => Promise<void> },
  approval: Promise<boolean>
) {
  const toolCallAbortController = { current: null as AbortController | null }
  const addToolOutput = vi.fn()
  const sessionData = {
    tools: [{ toolCallId: `${threadId}-c1`, toolName: 'slow_tool', input: {} }],
  } as unknown as SessionData
  const toolApprovalPromises = {
    current: new Map([[`${threadId}-c1`, approval]]),
  }
  return {
    deps: {
      threadId,
      sessionData,
      serviceHub: { mcp: () => mcp } as unknown as ServiceHub,
      projectId: undefined,
      getModelSelection: () =>
        ({ selectedModel: undefined, selectedProvider: 'llamacpp' }) as never,
      toolCallAbortController,
      toolApprovalPromises,
      getAddToolOutput: () => addToolOutput,
      setChatMessagesRef: { current: null },
    },
    addToolOutput,
    toolCallAbortController,
  }
}

describe('Stop mid-tool-call', () => {
  beforeEach(() => {
    useAppState.setState({ mcpToolNames: new Set(['slow_tool']) })
  })

  it('ends the loop at once while an MCP call is still out, and cancels it', async () => {
    const cancelToolCall = vi.fn(async () => {})
    const callTool = vi.fn(() => never())
    const threadId = 'tool-run'
    const { deps, addToolOutput, toolCallAbortController } = loopDeps(
      threadId,
      { callTool, cancelToolCall },
      Promise.resolve(true)
    )
    runChatToolLoop(deps, [], 'm1')
    await vi.waitFor(() => expect(callTool).toHaveBeenCalled())
    expect(useAppState.getState().busyThreads[threadId]).toBe(true)

    const stopStream = vi.fn()
    stopChatTurn({
      toolAbort: toolCallAbortController,
      stopDelegation: () => {},
      stopStream,
      cancelToolCall: () => useAppState.getState().cancelToolCalls?.[threadId]?.(),
    })

    await vi.waitFor(
      () => expect(useAppState.getState().busyThreads[threadId]).toBeFalsy(),
      { timeout: 1000 }
    )
    expect(cancelToolCall).toHaveBeenCalledTimes(1)
    expect(stopStream).toHaveBeenCalled()
    // Nothing is handed back to the model for another reply.
    expect(addToolOutput).not.toHaveBeenCalled()
    expect(deps.sessionData.tools).toEqual([])
  })

  it('ends the loop at once while a call waits for approval, and withdraws the prompt', async () => {
    const callTool = vi.fn(() => never())
    const threadId = 'tool-approval'
    const resolveApproval = vi.fn()
    useToolApprovalRequests.setState({
      pending: {
        req1: {
          threadId,
          toolCallId: `${threadId}-c1`,
          toolName: 'slow_tool',
          resolve: resolveApproval,
        } as never,
      },
    })
    const { deps, addToolOutput, toolCallAbortController } = loopDeps(
      threadId,
      { callTool, cancelToolCall: vi.fn(async () => {}) },
      never<boolean>()
    )
    runChatToolLoop(deps, [], 'm1')
    await tick()
    expect(useAppState.getState().busyThreads[threadId]).toBe(true)

    stopChatTurn({
      toolAbort: toolCallAbortController,
      stopDelegation: () => {},
      stopStream: () => {},
    })

    await vi.waitFor(
      () => expect(useAppState.getState().busyThreads[threadId]).toBeFalsy(),
      { timeout: 1000 }
    )
    expect(callTool).not.toHaveBeenCalled()
    expect(addToolOutput).not.toHaveBeenCalled()
    expect(resolveApproval).toHaveBeenCalledWith(false)
    expect(
      Object.values(useToolApprovalRequests.getState().pending).some(
        (p) => (p as { threadId: string }).threadId === threadId
      )
    ).toBe(false)
  })
})
