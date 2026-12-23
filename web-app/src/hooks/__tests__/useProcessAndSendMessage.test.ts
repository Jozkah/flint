import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const h = vi.hoisted(() => ({ process: vi.fn() }))

vi.mock('@/lib/attachmentProcessing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/attachmentProcessing')>()),
  processAttachmentsForSend: h.process,
}))

import { useMessages } from '@/hooks/useMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useProcessAndSendMessage } from '../useProcessAndSendMessage'

const WINDOW = 8_000

/** The limits the attachments are processed with, for one attached document. */
async function limitsFor(projectId: string | undefined, historyChars: number) {
  useMessages.setState({
    messages: {
      t1: [
        { id: 'm1', content: [{ type: 'text', text: { value: 'x'.repeat(historyChars) } }] },
      ],
    },
  } as never)
  const { result } = renderHook(() =>
    useProcessAndSendMessage({
      threadId: 't1',
      thread: { id: 't1', metadata: projectId ? { project: { id: projectId } } : {} },
      selectedModel: { id: 'm', capabilities: [] },
      selectedProvider: 'p',
      toolsEnabled: false,
      serviceHub: {},
      attachmentsKey: 't1',
      getAttachments: () => [
        { type: 'document', name: 'page.html', path: '/page.html', fileType: 'html' },
      ],
      setAttachmentsForThread: vi.fn(),
      clearAttachmentsForThread: vi.fn(),
      titleAbortRef: { current: null },
      pendingAssistantParentId: { current: null },
      addMessage: vi.fn(),
      setChatMessages: vi.fn(),
      sendMessage: vi.fn(),
      t: (key: string) => key,
    } as never)
  )
  await result.current('change the title')
  return h.process.mock.calls.at(-1)![0]
}

describe('the room a document has in the prompt', () => {
  beforeEach(() => {
    h.process.mockReset()
    h.process.mockImplementation(async ({ attachments }) => ({
      processedAttachments: attachments,
      hasEmbeddedDocuments: false,
    }))
    const model = { id: 'm', capabilities: [], settings: { ctx_len: { controller_props: { value: WINDOW } } } }
    useModelProvider.setState({
      selectedModel: model,
      selectedProvider: 'p',
      providers: [{ provider: 'p', active: true, models: [model], settings: [] }],
    } as never)
  })

  it('is known in a project too, where documents are not routed by it', async () => {
    const limits = await limitsFor('p1', 0)
    expect(limits.inlineRoom).toBe(WINDOW * 0.75)
    expect(limits.contextThreshold).toBeUndefined()
  })

  it('is none, not unknown, once the conversation fills the window', async () => {
    const limits = await limitsFor(undefined, 100_000)
    expect(limits.inlineRoom).toBe(0)
    expect(limits.contextThreshold).toBeUndefined()
  })
})
