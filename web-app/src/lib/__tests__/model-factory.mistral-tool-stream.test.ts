import { afterEach, describe, expect, it, vi } from 'vitest'
import { streamText, tool } from 'ai'
import { z } from 'zod'

vi.mock('@/lib/apiFormatMemory', () => ({ rememberApiFormat: vi.fn() }))
import { ModelFactory } from '../model-factory'

const provider = (name: string, base_url: string, extra: object = {}) =>
  ({
    provider: name,
    base_url,
    api_key: 'test-key',
    active: true,
    settings: [],
    models: [{ id: 'm' }],
    ...extra,
  }) as never

const sse = (chunks: unknown[]) =>
  new Response(
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
      'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }
  )

const stubFetch = (reply: () => Response) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => reply())
  vi.stubGlobal('fetch', fetch)
}

afterEach(() => vi.unstubAllGlobals())

// janhq/jan#9814
describe('Mistral', () => {
  it('joins a tool call streamed in pieces', async () => {
    const chunk = (delta: object, finish_reason: string | null = null) => ({
      id: 'r',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta, finish_reason }],
    })
    const piece = (fn: object, id?: string) =>
      chunk({ tool_calls: [{ index: 0, ...(id ? { id } : {}), function: fn }] })
    stubFetch(() =>
      sse([
        chunk({ role: 'assistant', content: '' }),
        piece({ name: 'read', arguments: '' }, 'call12345'),
        piece({ arguments: '{"path":' }),
        piece({ arguments: '"a.txt"}' }),
        chunk({ content: '' }, 'tool_calls'),
      ])
    )
    const model = await ModelFactory.createModel(
      'm',
      provider('mistral', 'https://api.mistral.ai/v1')
    )
    const onError = vi.fn()
    const result = streamText({
      model,
      prompt: 'read a.txt',
      tools: { read: tool({ inputSchema: z.object({ path: z.string() }) }) },
      maxRetries: 0,
      onError,
    })
    await result.consumeStream()
    expect(onError).not.toHaveBeenCalled()
    expect((await result.toolCalls).map((c) => c.input)).toEqual([{ path: 'a.txt' }])
  })
})
