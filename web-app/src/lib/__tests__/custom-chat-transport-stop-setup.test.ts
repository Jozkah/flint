import { describe, expect, it, vi } from 'vitest'
import { Chat } from '@ai-sdk/react'
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai'
import { CustomChatTransport } from '@/lib/custom-chat-transport'

// Stop pressed while a request is still being set up (thread hydration, model
// load, tool refresh, context measuring, compaction): the chat stayed
// "submitted" -- Stop shown, nothing stopping -- until the setup returned.

type Setup = { prepareAndSend: () => Promise<ReadableStream<UIMessageChunk>> }

function transportWith(prepareAndSend: Setup['prepareAndSend']) {
  const transport = Object.create(CustomChatTransport.prototype) as CustomChatTransport &
    Setup
  transport.prepareAndSend = prepareAndSend
  return transport as unknown as ChatTransport<UIMessage>
}

describe('CustomChatTransport.sendMessages and Stop', () => {
  it('ends the turn the moment Stop is pressed during setup', async () => {
    const transport = transportWith(() => new Promise(() => {}))
    const onFinish = vi.fn()
    const chat = new Chat<UIMessage>({ id: 'stop-setup', transport, onFinish })
    const sent = chat.sendMessage({ text: 'hi' })
    await new Promise((r) => setTimeout(r, 0))
    expect(chat.status).toBe('submitted')
    const started = Date.now()
    await chat.stop()
    await sent
    expect(Date.now() - started).toBeLessThan(1000)
    expect(chat.status).toBe('ready')
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ isAbort: true }))
  })

  it('cancels a stream that arrives after the stop, ending its request', async () => {
    let deliver!: (s: ReadableStream<UIMessageChunk>) => void
    const transport = transportWith(() => new Promise((r) => (deliver = r)))
    const controller = new AbortController()
    const sent = transport.sendMessages({
      chatId: 'late',
      messages: [],
      abortSignal: controller.signal,
      trigger: 'submit-message',
      messageId: undefined,
    })
    controller.abort()
    await expect(sent).rejects.toMatchObject({ name: 'AbortError' })
    const cancel = vi.fn()
    deliver(new ReadableStream<UIMessageChunk>({ cancel }))
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
  })
})
