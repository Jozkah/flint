/**
 * What a model is told after its chat was compacted: the summary stands for
 * everything before it, and is all that is left of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, net, says as asks, selects } from '@/test/surfaces'
import { invoke } from '@tauri-apps/api/core'
import { useModelProvider } from '@/hooks/useModelProvider'
import { writeChatCompaction } from '@/lib/chatCompaction'
import { answers, completes, httpError, scripted, type Sent } from '@/test/scriptedServer'

const engine = { provider: 'llamacpp', base_url: '', model: 'a-model' }
const own = {
  provider: 'my-vllm',
  base_url: 'https://llm.example.com/v1',
  model: 'house-model',
}
const router = {
  provider: 'openrouter',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'some/model',
}
const openai = {
  provider: 'groq',
  base_url: 'https://api.groq.com/openai/v1',
  model: 'some-model',
}

const told = ({ messages }: Sent) => JSON.stringify(messages)

/** An answered question about each of `topics`. */
const talk = (...topics: string[]) =>
  topics.flatMap((topic) => [
    asks(`tell me about ${topic}`, `u-${topic}`),
    {
      id: `a-${topic}`,
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: `All of ${topic}.` }],
    },
  ])

/** A chat whose messages up to `boundaryId` are covered by a summary. */
function compactedAt(boundaryId: string): Chat {
  const [model] = useModelProvider.getState().providers[0].models
  model.settings = {
    max_context_tokens: { key: 'max_context_tokens', controller_props: { value: 32_000 } },
  } as never
  useModelProvider.setState({ selectedModel: model })
  writeChatCompaction('t', {
    record: { summarizedCount: 2, summary: 'The key is in the shed.', at: 1, reason: 'threshold' },
    boundaryId,
    latestRequest: null,
  })
  return new Chat()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'plugin:llamacpp|find_session_by_model'
      ? { pid: 1, port: 3999, model_id: engine.model, api_key: 'k' }
      : []
  )
})
afterEach(() => {
  writeChatCompaction('t', null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('after a compaction the model still knows what was said', () => {
  it.each([
    ['Flint’s own engine', engine],
    ['a server of one’s own', own],
    ['OpenRouter', router],
    ['a service that takes system messages', openai],
  ])('with %s', async (_, service) => {
    selects(service)
    const chat = compactedAt('u-boats')
    const server = scripted([answers('one'), answers('two')])
    net.fetch = server.fetch
    chat.messages = talk('keys', 'boats')
    expect(await chat.say('and now?')).toBe('one')
    expect(await chat.say('more')).toBe('two')
    for (const sent of server.sent) {
      expect(told(sent)).toContain('The key is in the shed.')
      expect(told(sent)).toContain('tell me about boats')
      expect(told(sent)).not.toContain('tell me about keys')
      const roles = sent.messages.map((m) => m.role)
      expect(roles.filter((role, i) => role === roles[i - 1])).toEqual([])
    }
  })

  it('also when the question after it was never answered', async () => {
    selects(engine)
    const chat = compactedAt('u-boats')
    const server = scripted([answers('one')])
    net.fetch = server.fetch
    chat.messages = [...talk('keys'), asks('tell me about boats', 'u-boats')]
    expect(await chat.say('and now?')).toBe('one')
    expect(told(server.sent[0])).toContain('The key is in the shed.')
    // That question is left out as in any other chat.
    expect(told(server.sent[0])).not.toContain('boats')
  })

  it('when the server had said that the conversation was too long', async () => {
    selects(own)
    const chat = new Chat()
    const server = scripted([answers('one')], (sent) =>
      !sent.stream
        ? completes('<summary>The key is in the shed.</summary>')
        : told(sent).includes('tell me about keys')
          ? httpError(400, "This model's maximum context length is 4096 tokens.")
          : undefined
    )
    net.fetch = server.fetch
    chat.messages = talk('keys', 'boats', 'cars', 'dogs', 'eggs', 'fish')
    expect(await chat.say('and now?')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(told(server.sent.at(-1)!)).toContain('The key is in the shed.')
  })
})
