import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  props: vi.fn(),
  providers: {} as Record<string, unknown>,
}))
vi.mock('@/lib/providerFetch', () => ({ providerFetch: h.fetch }))
vi.mock('@/lib/llamacppRouterProps', () => ({
  getLocalPropsExtension: (id: string) =>
    id === 'llamacpp' ? { getModelProps: h.props } : undefined,
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({ getProviderByName: (id: string) => h.providers[id] }),
  },
}))

import {
  learnServerLimit,
  planningCapabilities,
  runningWindow,
} from '@/lib/runningWindow'
import { resetServerWindowCache } from '@/lib/serverWindow'
import { resetOllamaWindowState } from '@/lib/ollamaWindow'
import { forgetAllServerLimits, serverReportedLimit } from '@/lib/contextLimitRecovery'

/** Answers by path; anything else is a 404. */
const server = (routes: Record<string, unknown | (() => unknown)>) =>
  h.fetch.mockImplementation(async (url: string) => {
    const path = new URL(url).pathname
    if (!(path in routes)) return { ok: false, json: async () => ({}), text: async () => '' }
    const body = typeof routes[path] === 'function' ? (routes[path] as () => unknown)() : routes[path]
    return { ok: true, json: async () => body, text: async () => JSON.stringify(body) }
  })
const asked = () => h.fetch.mock.calls.map(([url]) => new URL(url as string).pathname)

beforeEach(() => {
  h.fetch.mockReset()
  h.props.mockReset()
  resetServerWindowCache()
  resetOllamaWindowState()
  forgetAllServerLimits()
  h.providers = {
    llamacpp: { provider: 'llamacpp' },
    mine: { provider: 'mine', base_url: 'http://127.0.0.1:8080/v1' },
    studio: { provider: 'studio', base_url: 'http://localhost:1234/v1' },
    ollama: { provider: 'ollama', base_url: 'http://localhost:11434/v1' },
    cloud: { provider: 'cloud', base_url: 'https://api.example.com/v1' },
  }
})

describe('the window a model runs in right now', () => {
  it("is what the app's own engine loaded it with", async () => {
    h.props.mockResolvedValue({ nCtx: 8192 })
    expect(await runningWindow('llamacpp', 'qwen3-8b')).toBe(8192)
  })

  it('is not known while that engine has not loaded it', async () => {
    h.props.mockResolvedValue(undefined)
    expect(await runningWindow('llamacpp', 'qwen3-8b')).toBeNull()
    h.props.mockRejectedValue(new Error('router down'))
    expect(await runningWindow('llamacpp', 'qwen3-8b')).toBeNull()
  })

  it("is asked of a server of the user's own", async () => {
    server({ '/props': { default_generation_settings: { n_ctx: 16384 } } })
    expect(await runningWindow('mine', 'qwen3-8b')).toBe(16384)
  })

  it('is never asked of a hosted service', async () => {
    expect(await runningWindow('cloud', 'qwen3-max')).toBeNull()
    expect(h.fetch).not.toHaveBeenCalled()
  })
})

// LM Studio loads a model with 4,096 tokens whatever it was trained for, and
// names that only in its own API.
describe('a model in LM Studio', () => {
  const v1 = { data: [{ id: 'qwen3-8b', object: 'model' }, { id: 'other', object: 'model' }] }

  it('runs in the context it was loaded with', async () => {
    server({
      // It answers a path it does not have with 200 and an error.
      '/props': { error: 'Unexpected endpoint or method. (GET /props)' },
      '/v1/models': v1,
      '/api/v0/models': {
        data: [
          { id: 'other', state: 'loaded', loaded_context_length: 32768, max_context_length: 131072 },
          { id: 'qwen3-8b', state: 'loaded', loaded_context_length: 4096, max_context_length: 40960 },
        ],
      },
    })
    expect(await runningWindow('studio', 'qwen3-8b')).toBe(4096)
  })

  it('is asked in its newer API when the older one is gone', async () => {
    server({
      '/v1/models': v1,
      '/api/v1/models': {
        models: [
          { key: 'qwen3-8b', max_context_length: 40960, loaded_instances: [{ id: 'a', config: { context_length: 8192 } }] },
        ],
      },
    })
    expect(await runningWindow('studio', 'qwen3-8b')).toBe(8192)
  })

  it('has no window yet before it is loaded: the maximum is not one', async () => {
    server({
      '/v1/models': v1,
      '/api/v0/models': { data: [{ id: 'qwen3-8b', state: 'not-loaded', max_context_length: 40960 }] },
      '/api/v1/models': { models: [{ key: 'qwen3-8b', max_context_length: 40960, loaded_instances: [] }] },
    })
    expect(await runningWindow('studio', 'qwen3-8b')).toBeNull()
  })
})

// Ollama cuts a long prompt without a word, names the window of a loaded model
// only, and unloads one after five idle minutes.
describe('a model in Ollama', () => {
  it('is loaded to learn its window, as the prompt would do anyway', async () => {
    let loaded = false
    server({
      '/api/ps': () => ({
        models: loaded ? [{ name: 'qwen3:8b', context_length: 4096 }] : [],
      }),
      '/api/show': { model_info: { 'qwen3.context_length': 40960 } },
      '/api/generate': () => {
        loaded = true
        return { done: true, done_reason: 'load' }
      },
    })
    expect(await runningWindow('ollama', 'qwen3:8b')).toBe(4096)
    const load = h.fetch.mock.calls.find(([url]) => (url as string).endsWith('/api/generate'))
    expect(JSON.parse((load?.[1] as { body: string }).body)).toEqual({ model: 'qwen3:8b' })
  })

  it('is not loaded when it already says its window', async () => {
    server({ '/api/ps': { models: [{ name: 'qwen3:8b', context_length: 32768 }] } })
    expect(await runningWindow('ollama', 'qwen3:8b')).toBe(32768)
    expect(asked()).toEqual(['/api/ps'])
  })

  it('is loaded once, not before every request, when that does not help', async () => {
    server({ '/api/ps': { models: [] }, '/api/show': {}, '/api/generate': {} })
    expect(await runningWindow('ollama', 'gpt-oss:120b-cloud')).toBeNull()
    expect(await runningWindow('ollama', 'gpt-oss:120b-cloud')).toBeNull()
    expect(asked().filter((p) => p === '/api/generate')).toHaveLength(1)
  })

  it('is not asked about any further when it is down', async () => {
    h.fetch.mockRejectedValue(new Error('connection refused'))
    expect(await runningWindow('ollama', 'qwen3:8b')).toBeNull()
    expect(asked()).toEqual(['/api/ps', '/api/show', '/api/generate'])
  })

  it('stops waiting for the load when the user presses Stop', async () => {
    const stop = new AbortController()
    h.fetch.mockImplementation((url: string, init: { signal?: AbortSignal }) => {
      if (!url.endsWith('/api/generate')) return Promise.resolve({ ok: true, json: async () => ({}) })
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        stop.abort()
      })
    })
    expect(await runningWindow('ollama', 'qwen3:8b', stop.signal)).toBeNull()
  })

  it('is left alone at a hosted Ollama', async () => {
    h.providers.ollama = { provider: 'ollama', base_url: 'https://ollama.com/v1' }
    server({ '/api/ps': { models: [] }, '/api/show': {}, '/api/generate': {} })
    expect(await runningWindow('ollama', 'gpt-oss:120b')).toBeNull()
    expect(asked()).not.toContain('/api/generate')
  })
})

describe('after a request was refused for its length', () => {
  const binding = { provider: 'mine', baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3-8b' }
  const states = (n: number) => server({ '/props': { default_generation_settings: { n_ctx: n } } })
  const refusal = (contextTokens: number) => ({
    contextTokens,
    requestTokens: contextTokens + 1000,
    via: 'structured-field' as const,
  })

  it('believes a server that was restarted with more room, at once', async () => {
    states(4096)
    expect(await runningWindow('mine', 'qwen3-8b')).toBe(4096)
    learnServerLimit(binding, refusal(4096))
    // The user reads "4,096 is too little" and restarts it with -c 32768.
    states(32768)
    expect(await runningWindow('mine', 'qwen3-8b')).toBe(32768)
    expect(serverReportedLimit(binding)).toBeNull()
  })

  it('keeps the refusal while the server says what it said before', async () => {
    // It lists 262,144 and refuses at 200,000.
    states(262144)
    await runningWindow('mine', 'qwen3-8b')
    learnServerLimit(binding, refusal(200000))
    expect(await runningWindow('mine', 'qwen3-8b')).toBe(200000)
    expect(await runningWindow('mine', 'qwen3-8b')).toBe(200000)
  })
})

describe('a window that was learned before the server was ever asked', () => {
  const states = (n: number) => server({ '/props': { default_generation_settings: { n_ctx: n } } })
  const learn = (model: string) =>
    learnServerLimit(
      { provider: 'mine', baseUrl: 'http://127.0.0.1:8080/v1', model },
      { contextTokens: 4096, requestTokens: null, via: 'full-window' }
    )

  // Seen live: a chat had just filled its 4,096 tokens and was shown as empty.
  it('holds while the server says the same', async () => {
    states(1_048_576)
    learn('first-word')
    expect(await runningWindow('mine', 'first-word')).toBe(4096)
    expect(await runningWindow('mine', 'first-word')).toBe(4096)
  })

  it('is given up once the server says something else', async () => {
    states(4096)
    learn('restarted')
    expect(await runningWindow('mine', 'restarted')).toBe(4096)
    states(32768)
    resetServerWindowCache()
    expect(await runningWindow('mine', 'restarted')).toBe(32768)
  })

  it('does not wait for a server that is down', async () => {
    h.fetch.mockRejectedValue(new Error('refused'))
    learn('down')
    expect(await runningWindow('mine', 'down')).toBeNull()
  })
})

describe('what a run is planned with', () => {
  const caps = (contextTokens: number | null, source: string) =>
    ({ contextTokens, trainingMaxTokens: null, source }) as never
  const mine = { provider: 'mine', base_url: 'http://127.0.0.1:8080/v1' }
  const cloud = { provider: 'cloud', base_url: 'https://api.example.com/v1' }

  it('is the window the model runs in, not the one described or guessed', () => {
    expect(planningCapabilities(caps(32768, 'bundled'), 16384, mine).contextTokens).toBe(16384)
    expect(planningCapabilities(caps(32768, 'bundled'), 1048576, mine).contextTokens).toBe(1048576)
    expect(planningCapabilities(caps(131072, 'provider-metadata'), 8192, mine).contextTokens).toBe(8192)
    expect(planningCapabilities(caps(null, 'unknown'), 8192, mine).source).toBe('local-runtime')
  })

  it("is never more than the user's own setting", () => {
    expect(planningCapabilities(caps(8192, 'user-override'), 131072, mine).contextTokens).toBe(8192)
    expect(planningCapabilities(caps(131072, 'user-override'), 8192, mine).contextTokens).toBe(8192)
  })

  it("is unknown when a hosted model's window was only guessed from its name", () => {
    expect(planningCapabilities(caps(32768, 'bundled'), null, cloud).contextTokens).toBeNull()
    // The engine says it once the model is loaded; no guess has to stand in.
    expect(
      planningCapabilities(caps(32768, 'bundled'), null, { provider: 'llamacpp' }).contextTokens
    ).toBeNull()
  })

  it("stays the guess on a server of the user's own that says nothing", () => {
    expect(planningCapabilities(caps(32768, 'bundled'), null, mine).contextTokens).toBe(32768)
    expect(planningCapabilities(caps(16384, 'server-response'), null, cloud).contextTokens).toBe(16384)
  })
})
