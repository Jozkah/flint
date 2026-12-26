import { describe, expect, it } from 'vitest'
import type { LanguageModelV3Content, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { withoutEmptyThinking } from '../emptyThinking'

async function stream(deltas: string[]): Promise<string[]> {
  const parts = [
    { type: 'text-start', id: 't' },
    ...deltas.map((delta) => ({ type: 'text-delta', id: 't', delta })),
    { type: 'text-end', id: 't' },
  ] as LanguageModelV3StreamPart[]
  const source = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      parts.forEach((part) => controller.enqueue(part))
      controller.close()
    },
  })
  const result = await withoutEmptyThinking().wrapStream!({
    doStream: async () => ({ stream: source }),
  } as never)
  const out: string[] = []
  const reader = result.stream.getReader()
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    if (next.value.type === 'text-delta') out.push(next.value.delta)
  }
  return out
}

async function generate(content: LanguageModelV3Content[]) {
  const result = await withoutEmptyThinking().wrapGenerate!({
    doGenerate: async () => ({ content }),
  } as never)
  return result.content
}

describe('withoutEmptyThinking', () => {
  it('drops an empty block however the stream cuts it', async () => {
    for (const deltas of [
      ['<think></think> Hello', ' there'],
      ['<think>', '</think>', '\n\n', 'Hello', ' there'],
      ['<thi', 'nk>\n</th', 'ink>Hello there'],
      [...'<think></think> Hello there'],
    ]) {
      expect((await stream(deltas)).join('')).toBe('Hello there')
    }
  })

  it('passes other text on as it comes', async () => {
    expect(await stream(['Hello', ' <think></think>'])).toEqual(['Hello', ' <think></think>'])
    expect((await stream(['<think>a', 'b</think>c'])).join('')).toBe('<think>ab</think>c')
    expect((await stream(['<b>', 'x'])).join('')).toBe('<b>x')
  })

  it('keeps the start of a tag the reply ends with, and says nothing for a bare block', async () => {
    expect(await stream(['<thi'])).toEqual(['<thi'])
    expect(await stream(['<think></think>\n'])).toEqual([])
  })

  it('does the same for a reply that comes whole', async () => {
    expect(await generate([{ type: 'text', text: '<think></think> Hi' }])).toEqual([
      { type: 'text', text: 'Hi' },
    ])
    expect(await generate([{ type: 'text', text: '<think></think>' }])).toEqual([])
    expect(await generate([{ type: 'text', text: 'a <think></think>' }])).toEqual([
      { type: 'text', text: 'a <think></think>' },
    ])
  })
})
