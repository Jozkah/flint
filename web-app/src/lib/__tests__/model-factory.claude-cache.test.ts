import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateText, type ModelMessage } from 'ai'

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

// AtomicBot-ai/Atomic-Chat#463
describe('Claude', () => {
  const marker = { type: 'ephemeral' }
  const run = async (messages: ModelMessage[]) => {
    const sent = stubFetch(() =>
      Response.json({
        id: 'r',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    )
    const model = await ModelFactory.createModel(
      'm',
      provider('anthropic', 'https://api.anthropic.com/v1')
    )
    await generateText({ model, system: 'Be brief.', messages, maxRetries: 0 })
    return sent()
  }

  it('is told to cache up to the system prompt and the newest message', async () => {
    const body = await run([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
    ])
    expect(body.system[0].cache_control).toEqual(marker)
    expect(body.messages[0].content[0]).not.toHaveProperty('cache_control')
    expect(body.messages[1].content[0]).not.toHaveProperty('cache_control')
    expect(body.messages[2].content[0].cache_control).toEqual(marker)
  })

  it('marks the tool result when the turn ends in one', async () => {
    const body = await run(afterToolCall)
    expect(body.messages.at(-1).content.at(-1)).toMatchObject({
      type: 'tool_result',
      cache_control: marker,
    })
  })

  it('marks the last message really sent when an empty one is dropped', async () => {
    const body = await run([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: '' },
    ])
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0].content[0].cache_control).toEqual(marker)
  })
})
