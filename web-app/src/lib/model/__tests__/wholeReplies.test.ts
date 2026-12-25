import { describe, expect, it } from 'vitest'
import { wholeWhenItSaysSo } from '../wholeReplies'

/** A reply that comes in these pieces, and whose connection then breaks. */
async function broken(...pieces: string[]): Promise<{ text: string; failed: boolean }> {
  const encoder = new TextEncoder()
  const left = [...pieces]
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      await new Promise((read) => setTimeout(read, 1))
      const next = left.shift()
      if (next === undefined) c.error(new Error('error decoding response body'))
      else c.enqueue(encoder.encode(next))
    },
  })
  const reader = wholeWhenItSaysSo(body).getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return { text, failed: false }
      text += decoder.decode(value)
    }
  } catch {
    return { text, failed: true }
  }
}

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

describe('a reply whose connection breaks', () => {
  it.each([
    ['Chat Completions', chunk({}, 'stop')],
    ['Chat Completions, spaced', 'data: {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}\n\n'],
    ['its last line', 'data: [DONE]\n\n'],
    ['Claude', 'event: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['Responses', 'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n'],
    ['Responses, cut', 'data: {"type":"response.incomplete","response":{}}\n\n'],
  ])('is whole once it says that it is over: %s', async (_, end) => {
    const text = chunk({ content: 'All of it.' }, null) + end
    expect(await broken(text)).toEqual({ text, failed: false })
    // Wherever the network cuts it.
    for (const at of [text.length - 20, text.length - 12, text.length - 5]) {
      expect(await broken(text.slice(0, at), text.slice(at))).toEqual({ text, failed: false })
    }
  })

  it.each([
    ['has more to come', chunk({ content: 'Half of' }, null)],
    // Some services send the field with every piece.
    ['names no reason yet', chunk({ content: 'Half of' }, '')],
    ['talks about it', chunk({ content: 'It ends with "finish_reason":"stop" and data: [DONE]\n\ndata: [DONE]' }, null)],
  ])('is not when it %s', async (_, text) => {
    expect(await broken(text)).toEqual({ text, failed: true })
  })
})
