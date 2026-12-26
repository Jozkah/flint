import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: vi.fn(() => ({})),
}))

import { useModelProvider } from '../useModelProvider'

// Characterization of the persisted-state migration: one run per stored
// version over a fixture that touches every branch. The snapshots pin the
// output so moving the code out of the store file cannot change behaviour.

const setting = (key: string, value: unknown) => ({
  key,
  title: key,
  description: key,
  controller_type: 'input',
  controller_props: { value },
})

function fixture() {
  return {
    selectedProvider: 'llamacpp',
    selectedModel: null,
    deletedModels: [
      'legacy-model',
      { provider: 'openai', id: 'gpt-x' },
      { provider: 'openai' },
      42,
      null,
    ],
    providers: [
      {
        provider: 'llamacpp',
        active: true,
        base_url: '',
        api_key: '',
        explore_models_url: '',
        settings: [
          setting('cont_batching', true),
          setting('flash_attn', true),
          setting('ctx_len', 8192),
          setting('auto_unload', false),
        ],
        models: [
          {
            id: 'bare',
            capabilities: ['completion', 'tools'],
            settings: {},
          },
          {
            id: 'bare',
            settings: undefined,
          },
          {
            id: 'with-template',
            settings: {
              chatTemplate: 'tpl',
              ctx_len: { controller_props: { value: 8192 } },
              auto_increase_ctx_len: true,
            },
          },
          {
            id: 'odd-ctx',
            settings: {
              ctx_len: { controller_props: { value: 'not-a-number' } },
              batch_size: { controller_props: { value: 1 } },
            },
          },
          {
            id: 'keep-ctx',
            settings: { ctx_len: { controller_props: { value: 4096 } } },
          },
        ],
      },
      {
        provider: 'anthropic',
        active: true,
        base_url: 'https://api.anthropic.com',
        api_key: '',
        explore_models_url: '',
        settings: [setting('base-url', 'https://api.anthropic.com')],
        models: [],
      },
      {
        provider: 'cohere',
        active: true,
        base_url: 'https://api.cohere.ai/compatibility',
        api_key: '',
        explore_models_url: '',
        settings: [setting('base-url', 'https://api.cohere.ai/compatibility')],
        models: [],
      },
      {
        provider: 'mistral',
        active: true,
        base_url: 'https://api.mistral.ai',
        api_key: '',
        explore_models_url: '',
        settings: [setting('base-url', 'https://api.mistral.ai')],
        models: [],
      },
      {
        provider: 'azure',
        active: true,
        base_url: 'https://your-resource-name.openai.azure.com/openai/v1',
        api_key: '',
        explore_models_url: '',
        settings: [
          setting('base-url', 'https://your-resource-name.openai.azure.com/openai/v1'),
        ],
        models: [],
      },
      {
        provider: 'openai',
        active: true,
        base_url: 'https://api.openai.com/v1',
        api_key: '',
        explore_models_url: '',
        settings: [setting('base-url', 'https://api.openai.com/v1')],
        models: [
          { id: 'gpt-x', capabilities: ['tools'] },
          { id: 'gpt-y' },
        ],
      },
    ],
  }
}

describe('useModelProvider migrate', () => {
  const migrate = useModelProvider.persist.getOptions().migrate!

  it('declares the current persisted version', () => {
    expect(useModelProvider.persist.getOptions().version).toBe(28)
  })

  for (let version = 0; version <= 27; version++) {
    it(`migrates a version ${version} state`, () => {
      expect(migrate(fixture(), version)).toMatchSnapshot()
    })
  }

  it('moves a saved Max Context Tokens onto the model contextWindow at v27', () => {
    const withLimits = () => ({
      providers: [
        {
          provider: 'openai',
          active: true,
          settings: [],
          models: [
            { id: 'saved', settings: { max_context_tokens: setting('max_context_tokens', 32768) } },
            { id: 'zero', settings: { max_context_tokens: setting('max_context_tokens', 0) } },
            { id: 'kept', contextWindow: 1000, settings: { max_context_tokens: setting('max_context_tokens', 32768) } },
            { id: 'out', settings: { max_output_tokens: setting('max_output_tokens', '4096') } },
            { id: 'bare' },
          ],
        },
      ],
    })
    type Out = { providers: Array<{ models: Array<{ id: string; contextWindow?: number; maxOutputTokens?: number }> }> }
    const models = (migrate(withLimits(), 26) as unknown as Out).providers[0].models
    const by = (id: string) => models.find((m) => m.id === id)!
    expect(by('saved').contextWindow).toBe(32768)
    expect(by('zero').contextWindow).toBeUndefined()
    expect(by('kept').contextWindow).toBe(1000)
    expect(by('out').maxOutputTokens).toBe(4096)
    expect(by('bare').contextWindow).toBeUndefined()
    // Already at v27: untouched.
    const current = (migrate(withLimits(), 27) as unknown as Out).providers[0].models
    expect(current.find((m) => m.id === 'saved')!.contextWindow).toBeUndefined()
  })

  it('gives stored models the tools they should have started with, at v28', () => {
    const chat = ['completion']
    const stored = (provider: string, base_url: string, models: object[]) => ({
      provider,
      base_url,
      active: true,
      settings: [],
      models,
    })
    const state = () => ({
      providers: [
        // Nine built-in services: a table that says "all of them" was read as "none".
        stored('deepseek', 'https://api.deepseek.com/v1', [
          { id: 'deepseek-flash', capabilities: chat },
          { id: 'deepseek-v4-pro', capabilities: chat, _userConfiguredCapabilities: true },
        ]),
        // A llama-server whose list describes its models without a word on tools.
        stored('my-llama-box', 'http://127.0.0.1:8080/v1', [
          { id: 'qwen3', capabilities: ['completion', 'vision'] },
          { id: 'nomic-embed-text', capabilities: chat },
        ]),
        stored('ollama', 'http://localhost:11434/v1', [{ id: 'qwen3:8b', capabilities: chat }]),
        // The table knows better, or the service's own list said no.
        stored('perplexity', 'https://api.perplexity.ai', [{ id: 'sonar-deep-research', capabilities: chat }]),
        stored('openrouter', 'https://openrouter.ai/api/v1', [{ id: 'a/plain', capabilities: chat }]),
        stored('my-router', 'https://openrouter.ai/api/v1', [{ id: 'a/plain', capabilities: chat }]),
        stored('requesty', 'https://router.requesty.ai/v1', [
          { id: 'b/plain', capabilities: chat },
          { id: 'draws', capabilities: ['image_generation'] },
        ]),
        // An engine reads it from the model file.
        stored('llamacpp', '', [{ id: 'local', capabilities: chat }]),
      ],
    })
    type Out = { providers: { provider: string; models: { id: string; capabilities: string[] }[] }[] }
    const withTools = (version: number) =>
      (migrate(state(), version) as unknown as Out).providers.flatMap((p) =>
        p.models.filter((m) => m.capabilities.includes('tools')).map((m) => `${p.provider}/${m.id}`)
      )
    expect(withTools(27)).toEqual(['deepseek/deepseek-flash', 'my-llama-box/qwen3', 'ollama/qwen3:8b'])
    const seeing = (migrate(state(), 27) as unknown as Out).providers[1].models[0]
    expect(seeing.capabilities).toEqual(['completion', 'vision', 'tools'])
    // Already at v28: what is off is off because someone turned it off.
    expect(withTools(28)).toEqual([])
  })

  it('keeps a context size of 8192 the user chose after v12, clears the seeded one', () => {
    const ctxOf = (state: unknown, id: string) =>
      (
        state as {
          providers: Array<{
            models: Array<{
              id: string
              settings: { ctx_len: { controller_props: { value: unknown } } }
            }>
          }>
        }
      ).providers[0].models.find((m) => m.id === id)!.settings.ctx_len
        .controller_props.value
    const chosen = migrate(fixture(), 14)
    expect(ctxOf(chosen, 'with-template')).toBe(8192)
    const seeded = migrate(fixture(), 20)
    expect(ctxOf(seeded, 'with-template')).toBe('')
  })

  it('passes through a missing state', () => {
    expect(migrate(undefined, 0)).toBeUndefined()
  })
})
