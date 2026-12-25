// A chat's reply is followed from its session, so it keeps coming when the
// desktop shows another chat. Nothing is mounted in these tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat } from '@ai-sdk/react'
import type { UIMessage, UIMessageChunk } from 'ai'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/hooks/useServiceHub', () => ({ getServiceHub: () => ({}) }))

import { useChatSessions } from '@/stores/chat-session-store'
import { startRemoteEventForwarding } from '../events'
import type { RemoteEvent } from '../protocol'
import { appSources } from '../sources'
import { resetStreams } from '../streams'

type Model = { write: (text: string) => void; end: () => void }

/** Asks something in a session whose model writes only when told to. */
async function ask(id: string): Promise<Model> {
  let out!: ReadableStreamDefaultController<UIMessageChunk>
  const transport = {
    sendMessages: async () =>
      new ReadableStream<UIMessageChunk>({
        start: (c) => {
          out = c
          c.enqueue({ type: 'start', messageId: `reply-${id}` })
          c.enqueue({ type: 'text-start', id: 't' })
        },
      }),
    reconnectToStream: async () => null,
  }
  const chat = useChatSessions
    .getState()
    .ensureSession(id, transport as never, () => new Chat<UIMessage>({ id, transport }))
  void chat.sendMessage({ text: 'Tell me a long story' })
  await vi.waitFor(() => expect(chat.status).toBe('streaming'))
  return {
    write: (delta) => out.enqueue({ type: 'text-delta', id: 't', delta }),
    end: () => {
      out.enqueue({ type: 'text-end', id: 't' })
      out.enqueue({ type: 'finish' })
      out.close()
    },
  }
}

const snapshot = (id: string) => appSources.streamSnapshot!('chat', id)

/** What a phone that follows `id` has on its screen after these events. */
function shown(emit: ReturnType<typeof vi.fn>, id: string) {
  let text = ''
  let ended = 0
  for (const [e] of emit.mock.calls as [RemoteEvent][]) {
    if (e.type === 'stream.delta' && e.id === id) text = text.slice(0, e.offset) + e.text
    if (e.type === 'stream.done' && e.id === id) ended++
  }
  return { text, ended }
}

let stop: (() => void) | null = null
beforeEach(() => resetStreams())
afterEach(() => {
  stop?.()
  stop = null
  useChatSessions.getState().clearSessions()
  resetStreams()
})

describe('the replies of two chats that run at once', () => {
  it('both reach a phone as they are written, and each ends once', async () => {
    const emit = vi.fn()
    stop = startRemoteEventForwarding(emit)
    const a = await ask('a')
    const b = await ask('b')
    a.write('Once ')
    b.write('Yes')
    await vi.waitFor(() => expect(shown(emit, 'a').text).toBe('Once '))
    await vi.waitFor(() => expect(shown(emit, 'b').text).toBe('Yes'))
    b.end()
    await vi.waitFor(() => expect(shown(emit, 'b')).toEqual({ text: 'Yes', ended: 1 }))
    a.write('upon a time')
    await vi.waitFor(() => expect(shown(emit, 'a')).toEqual({ text: 'Once upon a time', ended: 0 }))
    a.end()
    await vi.waitFor(() => expect(shown(emit, 'a')).toEqual({ text: 'Once upon a time', ended: 1 }))
  })

  it('can be asked for at any moment, also before events are forwarded', async () => {
    const a = await ask('a')
    await ask('b')
    a.write('Once ')
    await vi.waitFor(() => expect(snapshot('a')).toMatchObject({ messageId: 'reply-a', text: 'Once ' }))
    expect(snapshot('b')).toMatchObject({ messageId: 'reply-b', text: '' })
    a.end()
    await vi.waitFor(() => expect(snapshot('a')).toBeNull())
    expect(snapshot('unknown')).toBeNull()
  })

  it('go on for a phone that comes in the middle, or comes back', async () => {
    const a = await ask('a')
    a.write('Once ')
    await vi.waitFor(() => expect(snapshot('a')?.text).toBe('Once '))
    const first = vi.fn()
    stop = startRemoteEventForwarding(first)
    await vi.waitFor(() => expect(shown(first, 'a').text).toBe('Once '))
    stop()
    a.write('upon ')
    await vi.waitFor(() => expect(snapshot('a')?.text).toBe('Once upon '))
    const again = vi.fn()
    stop = startRemoteEventForwarding(again)
    a.write('a time')
    await vi.waitFor(() => expect(shown(again, 'a')).toEqual({ text: 'Once upon a time', ended: 0 }))
    expect(shown(first, 'a')).toEqual({ text: 'Once ', ended: 0 })
  })

  it('leave the other events alone when a chat cannot be followed', () => {
    const chat = { status: 'streaming', messages: [], stop: vi.fn() }
    useChatSessions.getState().ensureSession('a', {} as never, () => chat as never)
    expect(() => (stop = startRemoteEventForwarding(vi.fn()))).not.toThrow()
  })

  it('end for a phone when the chat is deleted', async () => {
    const emit = vi.fn()
    stop = startRemoteEventForwarding(emit)
    const a = await ask('a')
    a.write('Once ')
    await vi.waitFor(() => expect(shown(emit, 'a').text).toBe('Once '))
    useChatSessions.getState().removeSession('a')
    await vi.waitFor(() => expect(shown(emit, 'a').ended).toBe(1))
    expect(snapshot('a')).toBeNull()
  })
})
