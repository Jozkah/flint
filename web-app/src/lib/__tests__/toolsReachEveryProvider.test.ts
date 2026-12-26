/**
 * A tool offered to a model has to be in the request that leaves Flint,
 * whichever of the wire formats the provider speaks. Everything between the
 * caller and the wire is real; only the network is stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateText, jsonSchema, tool } from 'ai'

const h = vi.hoisted(() => {
  const sent: { url: string; body: Record<string, unknown> }[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    // What comes back does not matter here.
    return new Response(JSON.stringify({ error: { message: 'enough' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { sent }
})
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({ headers: {} })),
}))

import { ModelFactory } from '../model-factory'

const write = tool({
  description: 'write a file',
  inputSchema: jsonSchema<{ path: string }>({
    type: 'object',
    properties: { path: { type: 'string' } },
  }),
})

/** The names of the tools the request to `provider` offers. */
async function offered(id: string, provider: Record<string, unknown>) {
  const model = await ModelFactory.createModel(id, {
    active: true,
    api_key: 'k',
    settings: [],
    models: [{ id, capabilities: ['tools'] }],
    ...provider,
  } as never)
  await generateText({ model, prompt: 'go', tools: { write }, maxRetries: 0 }).catch(() => {})
  const { body } = h.sent[0]
  const tools = body.tools ?? (body.toolConfig as { tools?: unknown } | undefined)?.tools
  return [...JSON.stringify(tools ?? []).matchAll(/"name":"([^"]*)"/g)].map((m) => m[1])
}

beforeEach(() => {
  h.sent.length = 0
})

describe('the tools a model is offered', () => {
  it.each([
    ['Claude', 'claude-sonnet-5-5', { provider: 'anthropic', base_url: 'https://api.anthropic.com/v1' }],
    ['another service that speaks Claude\'s protocol', 'MiniMax-M2.7', { provider: 'my-gateway', api_type: 'anthropic', base_url: 'https://llm-host/v1' }],
    ['OpenAI', 'gpt-5', { provider: 'openai', base_url: 'https://api.openai.com/v1' }],
    ['Azure', 'gpt-5', { provider: 'azure', base_url: 'https://me.openai.azure.com/openai/v1' }],
    ['Gemini', 'gemini-3-pro', { provider: 'gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }],
    ['Mistral', 'mistral-large', { provider: 'mistral', base_url: 'https://api.mistral.ai/v1' }],
    ['Grok', 'grok-4', { provider: 'xai', base_url: 'https://api.x.ai/v1' }],
    ['Bedrock', 'us.anthropic.claude-sonnet-5-5', { provider: 'bedrock', base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com' }],
    ['an OpenAI-compatible server', 'm', { provider: 'my-server', base_url: 'https://llm-host/v1' }],
  ])('reach %s', async (_who, id, provider) => {
    expect(await offered(id, provider)).toEqual(['write'])
  })

  /** Unless told otherwise, that API has a model fill in every argument there is. */
  it.each([
    ['OpenAI', { provider: 'openai', base_url: 'https://api.openai.com/v1' }],
    ['Azure', { provider: 'azure', base_url: 'https://me.openai.azure.com/openai/v1' }],
    ['a server asked over the Responses API', {
      provider: 'my-server',
      base_url: 'https://llm-host/v1',
      models: [{ id: 'gpt-5', capabilities: ['tools'], apiFormat: 'responses' }],
    }],
  ])('keep their optional arguments optional at %s', async (_who, provider) => {
    expect(await offered('gpt-5', provider)).toEqual(['write'])
    expect(h.sent[0].url).toMatch(/\/responses$/)
    expect(h.sent[0].body.tools).toMatchObject([{ name: 'write', strict: false }])
  })
})
