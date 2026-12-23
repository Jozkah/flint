import { afterEach, describe, expect, it, vi } from 'vitest'
import { streamText, type ModelMessage } from 'ai'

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
  return () => JSON.parse(String(fetch.mock.calls[0][1]?.body))
}

afterEach(() => vi.unstubAllGlobals())

const afterToolCall: ModelMessage[] = [
  { role: 'user', content: 'Check the status.' },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'Use the tool.' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'status', input: {} },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'status',
        output: { type: 'text', value: 'Ready' },
      },
    ],
  },
]

// janhq/jan#9797
describe('a custom provider pointed at Groq', () => {
  const run = async (url: string) => {
    const sent = stubFetch(() =>
      sse([
        {
          id: 'r',
          created: 0,
          model: 'm',
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
        },
      ])
    )
    const model = await ModelFactory.createModel('m', provider('My Groq', url), {
      temperature: 0.5,
      top_k: 40,
    })
    await streamText({ model, messages: afterToolCall, maxRetries: 0 }).consumeStream()
    return sent()
  }

  it('is sent neither replayed reasoning nor samplers Groq refuses', async () => {
    const body = await run('https://api.groq.com/openai/v1')
    expect(body.temperature).toBe(0.5)
    expect(body).not.toHaveProperty('top_k')
    expect(body.messages[1].tool_calls).toHaveLength(1)
    expect(body.messages[1]).not.toHaveProperty('reasoning_content')
  })

  it('leaves another host with a similar name alone', async () => {
    const body = await run('https://api.groq.com.example/openai/v1')
    expect(body.top_k).toBe(40)
    expect(body.messages[1].reasoning_content).toBe('Use the tool.')
  })
})
