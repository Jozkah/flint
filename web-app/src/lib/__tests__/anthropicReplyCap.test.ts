/**
 * How long Claude, and what speaks its protocol, may reply. The protocol makes
 * the caller say, and the SDK says 4,096 for every model newer than itself.
 * Everything between Flint and the wire is real.
 */
import { describe, expect, it, vi } from 'vitest'
import { generateText } from 'ai'

const h = vi.hoisted(() => {
  const sent: { max_tokens?: number }[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return new Response(
      JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [{ type: 'text', text: 'hello' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  }) as typeof fetch
  return { sent }
})

import { ModelFactory } from '../model-factory'
import { providerModels } from '@/constants/models'

/** The cap a request to `id` goes out with. */
async function cap(
  id: string,
  { model = {}, asked, ...provider }: Record<string, unknown> & { asked?: number } = {}
) {
  h.sent.length = 0
  await generateText({
    model: await ModelFactory.createModel(id, {
      provider: 'anthropic',
      active: true,
      api_key: 'k',
      base_url: 'https://api.anthropic.com/v1',
      settings: [],
      models: [{ id, ...(model as object) }],
      ...provider,
    } as never),
    prompt: 'hi',
    maxOutputTokens: asked,
  })
  return h.sent[0].max_tokens
}

const gateway = { provider: 'my-gateway', api_type: 'anthropic', base_url: 'https://llm-host/v1' }

describe('the reply length asked of a model behind the Anthropic protocol', () => {
  it('is what the model can write, for every Claude Flint lists', async () => {
    for (const id of providerModels.anthropic.models) {
      expect([id, await cap(id)]).toEqual([id, expect.toSatisfy((n: number) => n >= 32_000)])
    }
  })

  it.each([
    ['claude-sonnet-5-5', 128_000],
    ['claude-opus-5-6-20261221', 128_000],
    ['claude-haiku-6', 128_000],
    ['anthropic/claude-sonnet-5.5', 128_000],
    ['claude-sonnet-4-6', 128_000],
    ['claude-haiku-4-5', 64_000],
    // Retired, and refuses more than it can write.
    ['claude-3-haiku-20240307', 4096],
    ['claude-3-5-sonnet-20241022', 4096],
  ])('%s: %i', async (id, tokens) => {
    expect(await cap(id)).toBe(tokens)
  })

  it('is a long one for another model that speaks it', async () => {
    expect(await cap('MiniMax-M2.7', gateway)).toBe(32_000)
  })

  it('leaves half of a small window for the conversation', async () => {
    expect(await cap('qwen3', { ...gateway, model: { contextWindow: 16_384 } })).toBe(8192)
  })

  it('is the one the caller asked for when it did', async () => {
    expect(await cap('claude-sonnet-5-5', { asked: 300 })).toBe(300)
    expect(await cap('MiniMax-M2.7', { ...gateway, asked: 60_000 })).toBe(60_000)
  })
})
