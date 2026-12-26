/**
 * A server on the user's own network often wants no key, whichever API it
 * speaks. The SDKs insist on one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { predefinedProviders } from '@/constants/providers'
import { Chat, cowork, net, room, says as asks, selects, type Service } from '@/test/surfaces'
import * as chatApi from '@/test/scriptedServer'
import * as claudeApi from '@/test/claudeServer'
import * as responsesApi from '@/test/responsesServer'

const at = (base_url: string, over: Record<string, unknown> = {}): Service => ({
  provider: 'my server',
  base_url,
  model: 'house-model',
  over: { api_key: '', ...over },
})
const responses = { models: [{ id: 'house-model', capabilities: ['tools'], apiFormat: 'responses' }] }
const listens = (fetch: typeof globalThis.fetch) => {
  const heard: Headers[] = []
  net.fetch = (input, init) => {
    heard.push(new Headers(init?.headers))
    return fetch(input, init)
  }
  return heard
}

const apis: [string, Record<string, unknown>, () => { fetch: unknown }][] = [
  ['Chat Completions', {}, () => chatApi.scripted([chatApi.answers('hello')])],
  ['the Responses API', responses, () => responsesApi.responsesServer([[responsesApi.says('hello')]])],
  ['Claude’s API', { api_type: 'anthropic' }, () => claudeApi.claudeServer([[claudeApi.says('hello')]])],
]

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each(apis)('over %s', (_, over, server) => {
  const serve = () => listens(server().fetch as typeof globalThis.fetch)

  it.each(['http://v100:8563/v1', 'http://192.168.1.20:8000/v1', 'http://box.tail1.ts.net/v1'])(
    'a server at %s answers without one',
    async (base_url) => {
      selects(at(base_url, over))
      const heard = serve()
      expect(await new Chat().say('hi')).toBe('hello')
      // Not an empty one either: a proxy in front may object to that.
      expect(heard.map((h) => [h.get('authorization'), h.get('x-api-key')])).toEqual([[null, null]])
    }
  )

  it('Cowork and rooms work without one too', async () => {
    selects(at('http://v100:8563/v1', over))
    serve()
    const { outcome } = await cowork([asks('go')])
    expect(outcome.errorText).toBeUndefined()
    serve()
    const [[, spoken]] = await room(at('http://v100:8563/v1', over), 1)
    expect(spoken).toBe('hello')
  })

  // Cloudflare's gateway, for one, keeps the maker's key itself.
  it('a gateway that knows the user by a secret of its own is asked', async () => {
    const custom_header = [{ header: 'cf-aig-authorization', value: 'Bearer secret', secret: true }]
    selects(at('https://llm.example.com/v1', { ...over, custom_header }))
    const heard = serve()
    expect(await new Chat().say('hi')).toBe('hello')
    expect(heard[0].get('cf-aig-authorization')).toBe('Bearer secret')
    expect(heard[0].get('authorization') ?? heard[0].get('x-api-key')).toBeNull()
  })

  it('a key that is there goes along', async () => {
    selects(at('http://v100:8563/v1', { ...over, api_key: 'secret' }))
    const heard = serve()
    expect(await new Chat().say('hi')).toBe('hello')
    expect(heard[0].get('authorization') ?? heard[0].get('x-api-key')).toContain('secret')
  })
})

it.each(['openai', 'anthropic', 'mistral', 'xai', 'gemini'])(
  '%s as it comes with the app is not asked without one',
  async (name) => {
    const { provider, base_url, models, ...over } = predefinedProviders.find(
      (p) => p.provider === name
    ) as unknown as ModelProvider
    const [{ id: model }] = [...models, { id: 'house-model' }]
    selects({ provider, base_url: base_url!, model, over })
    const heard = listens(chatApi.scripted([chatApi.answers('hello')]).fetch as typeof globalThis.fetch)
    await expect(new Chat().say('hi')).rejects.toThrow(`No API key configured for ${name}`)
    expect(heard).toEqual([])
  }
)

it.each(apis.slice(1))('a service on the internet is not asked without one over %s', async (_, over, server) => {
  selects(at('https://llm.example.com/v1', over))
  const heard = listens(server().fetch as typeof globalThis.fetch)
  await expect(new Chat().say('hi')).rejects.toThrow('No API key configured for my server')
  expect(heard).toEqual([])
})
