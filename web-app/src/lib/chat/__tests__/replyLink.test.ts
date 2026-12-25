import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadMessage } from '@janhq/core'
import { useMessages } from '@/hooks/useMessages'
import { resolveAssistantParentIn } from '@/lib/assistantReply'
import { getParentId } from '@/lib/message-branching'
import { createChatFinishHandler, type ChatFinishDeps } from '../chatFinishHandler'

const stored = (id: string, thread_id: string, parentId: string | null): ThreadMessage =>
  ({
    id,
    thread_id,
    role: 'user',
    content: [{ type: 'text', text: { value: id, annotations: [] } }],
    created_at: 1,
    metadata: { parentId },
  }) as unknown as ThreadMessage

/** A reply of chat `a` ends while its view holds the link `pending`. */
function finishIn(pending: string | null) {
  const link = { current: pending }
  const addMessage = vi.fn()
  createChatFinishHandler({
    threadId: 'a',
    sessionData: { tools: [] },
    getModelSelection: () => ({}),
    continueReplaceIdRef: { current: null },
    pendingAssistantParentId: link,
    pendingContinuationRef: { current: null },
    recoverContextLimitRef: { current: null },
    setChatMessagesRef: { current: null },
    toolCallAbortController: { current: null },
    toolApprovalPromises: { current: new Map() },
    titleAbortRef: { current: null },
    getAddToolOutput: () => vi.fn(),
    setContextLimitError: vi.fn(),
    setPendingContinueMessage: vi.fn(),
    resolveAssistantParent: (id: string | undefined) =>
      resolveAssistantParentIn(useMessages.getState().getMessages('a'), undefined, id),
    addMessage,
    updateMessage: vi.fn(),
    deleteMessage: vi.fn(),
  } as unknown as ChatFinishDeps)({
    message: { id: 'r', role: 'assistant', parts: [{ type: 'text', text: 'done' }], metadata: { finishReason: 'stop' } },
    messages: [],
    isAbort: false,
    isError: false,
    isDisconnect: false,
  } as never)
  return { link, parent: getParentId(addMessage.mock.calls[0][0]) }
}

describe('the question a reply is saved under', () => {
  beforeEach(() => {
    useMessages.setState({ messages: { a: [stored('a1', 'a', null)], b: [stored('b1', 'b', null)] } } as never)
  })

  it('is the one its chat waits for', () => {
    const { link, parent } = finishIn('a1')
    expect(parent).toBe('a1')
    expect(link.current).toBeNull()
  })

  it('is never one of another chat, which the view shows by now', () => {
    const { link, parent } = finishIn('b1')
    expect(parent).toBe('a1')
    // That chat's own reply still needs it.
    expect(link.current).toBe('b1')
  })
})
