import { renderHook } from '@testing-library/react'
import type { UIMessage } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readChatCompaction,
  requestChatCompaction,
  writeChatCompaction,
} from '@/lib/chatCompaction'
import type { CompactionRecord } from '@/lib/compaction'
import { useChatCompaction } from '../useChatCompaction'

vi.mock('sonner', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() } }))

const message = (id: string, role: UIMessage['role']): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text: id }] }) as UIMessage
const record: CompactionRecord = { summarizedCount: 2, summary: 'gist', at: 1, reason: 'manual' }
const talk = [message('u0', 'user'), message('a0', 'assistant'), message('u1', 'user')]

/** `/compact`, and what was done to the conversation while the summary was written. */
function compact(meanwhile: (ref: { current: UIMessage[] }) => void): Promise<string> {
  const chatMessagesRef = { current: talk }
  const compactNow = vi.fn(async () => {
    meanwhile(chatMessagesRef)
    writeChatCompaction('t', { record, boundaryId: 'u1', latestRequest: null, firstRequest: 'u0' })
    return record
  })
  const given = {
    threadId: 't',
    status: 'ready',
    compactNow,
    sideQuestion: vi.fn(),
    chatMessages: talk,
    chatMessagesRef,
    toolCallAbortController: { current: null },
    handleContinue: vi.fn(),
    handleGoOn: vi.fn(),
    t: (key: string) => key,
    thread: undefined,
    recoverContextLimitRef: { current: null },
    setGrowingContext: vi.fn(),
  }
  renderHook(() =>
    useChatCompaction(given as unknown as Parameters<typeof useChatCompaction>[0])
  )
  return new Promise((done) => requestChatCompaction('t', undefined, done))
}

describe('/compact', () => {
  beforeEach(() => writeChatCompaction('t', null))

  it('keeps the summary when the conversation only went on', async () => {
    const said = await compact((ref) => (ref.current = [...ref.current, message('u2', 'user')]))
    expect(said).toBe('common:budget.compactDone')
    expect(readChatCompaction('t')?.record).toEqual(record)
  })

  it('keeps none of a message that was deleted while it was written', async () => {
    const said = await compact((ref) => (ref.current = ref.current.slice(1)))
    expect(said).toBe('common:budget.compactFailed')
    expect(readChatCompaction('t')).toBeNull()
  })
})
