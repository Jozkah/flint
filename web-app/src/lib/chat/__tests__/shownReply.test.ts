import { expect, it, vi } from 'vitest'
import type { ThreadMessage } from '@janhq/core'
import { useMessages } from '@/hooks/useMessages'
import { createChatFinishHandler, type ChatFinishDeps } from '../chatFinishHandler'

const stored = (id: string, role: string, metadata: object) =>
  ({
    id,
    role,
    thread_id: 'a',
    content: [{ type: 'text', text: { value: id, annotations: [] } }],
    created_at: 1,
    metadata,
  }) as unknown as ThreadMessage

it('a question shows the reply that just ended, also when a part of it was saved on the way', () => {
  const updateMessage = vi.fn()
  useMessages.setState({
    messages: {
      a: [
        stored('q', 'user', { parentId: null, activeChildId: 'old' }),
        stored('old', 'assistant', { parentId: 'q' }),
        stored('r', 'assistant', { parentId: 'q', interrupted: 'checkpoint' }),
      ],
    },
  } as never)
  createChatFinishHandler({
    threadId: 'a',
    sessionData: { tools: [] },
    getModelSelection: () => ({}),
    continueReplaceIdRef: { current: null },
    pendingAssistantParentId: { current: 'q' },
    pendingContinuationRef: { current: null },
    recoverContextLimitRef: { current: null },
    setChatMessagesRef: { current: null },
    toolCallAbortController: { current: null },
    toolApprovalPromises: { current: new Map() },
    titleAbortRef: { current: null },
    getAddToolOutput: () => vi.fn(),
    setContextLimitError: vi.fn(),
    setPendingContinueMessage: vi.fn(),
    resolveAssistantParent: () => 'q',
    addMessage: vi.fn(),
    updateMessage,
    deleteMessage: vi.fn(),
  } as unknown as ChatFinishDeps)({
    message: { id: 'r', role: 'assistant', parts: [{ type: 'text', text: 'done' }], metadata: { finishReason: 'stop' } },
    messages: [],
    isAbort: false,
    isError: false,
    isDisconnect: false,
  } as never)
  const question = updateMessage.mock.calls.map(([m]) => m as ThreadMessage).filter((m) => m.id === 'q')
  expect(question.at(-1)?.metadata?.activeChildId).toBe('r')
})
