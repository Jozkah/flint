import { describe, it, expect, afterEach } from 'vitest'
import {
  contextIsResizable,
  guessIsPlannedFor,
  knownContextWindow,
  statedContextWindow,
  stoppedAtContextLimit,
} from '@/lib/knownContextWindow'
import {
  forgetAllServerLimits,
  rememberServerLimit,
} from '@/lib/contextLimitRecovery'
import { recordListedWindows, resetListedWindows } from '@/lib/listedWindows'

const customProvider = { provider: 'my-vllm', base_url: 'http://127.0.0.1:8000/v1' }

describe('knownContextWindow', () => {
  afterEach(() => forgetAllServerLimits())

  it('reads the window the user configured', () => {
    const model = {
      id: 'custom-model',
      settings: { ctx_len: { controller_props: { value: 16384 } } },
    }
    expect(knownContextWindow(model, customProvider)).toBe(16384)
  })

  // janhq/jan#8760: a custom endpoint model has no ctx_len, and the chat route
  // used to assume 32,768 for it.
  it('knows nothing about a custom model that reports nothing', () => {
    expect(knownContextWindow({ id: 'custom-model' }, customProvider)).toBeNull()
  })

  it('uses what the provider describes', () => {
    expect(
      knownContextWindow({ id: 'custom-model', max_model_len: 131072 }, customProvider)
    ).toBe(131072)
  })

  it('uses what the server said when it refused a request', () => {
    rememberServerLimit(
      { provider: 'my-vllm', baseUrl: 'http://127.0.0.1:8000/v1', model: 'custom-model' },
      { contextTokens: 8192, requestTokens: 9000, via: 'structured-field' }
    )
    expect(knownContextWindow({ id: 'custom-model' }, customProvider)).toBe(8192)
  })

  it('does not borrow a limit learned from another endpoint', () => {
    rememberServerLimit(
      { provider: 'my-vllm', baseUrl: 'http://other:8000/v1', model: 'custom-model' },
      { contextTokens: 8192, requestTokens: 9000, via: 'structured-field' }
    )
    expect(knownContextWindow({ id: 'custom-model' }, customProvider)).toBeNull()
  })

  it("uses llama-server's meta.n_ctx from the endpoint's model list (RQA-014)", () => {
    recordListedWindows(customProvider.base_url, {
      data: [{ id: 'deepseek', meta: { n_ctx: 32768, n_ctx_train: 163840 } }],
    })
    try {
      expect(knownContextWindow({ id: 'deepseek' }, customProvider)).toBe(32768)
    } finally {
      resetListedWindows()
    }
  })

  it('uses the window Groq lists with its models', () => {
    const groq = { provider: 'groq', base_url: 'https://api.groq.com/openai/v1' }
    recordListedWindows(groq.base_url, {
      data: [{ id: 'some-model', context_window: 131072, max_completion_tokens: 32768 }],
    })
    try {
      expect(knownContextWindow({ id: 'some-model' }, groq)).toBe(131072)
    } finally {
      resetListedWindows()
    }
  })

  it('has nothing to say without a model', () => {
    expect(knownContextWindow(null, customProvider)).toBeNull()
    expect(knownContextWindow({ id: '' }, customProvider)).toBeNull()
  })
})

describe('a window only guessed from the model name', () => {
  const hosted = { provider: 'my-cloud', base_url: 'https://api.example.com/v1' }

  it('is not one anybody stated', () => {
    // A hosted Qwen3 cut off by its reply cap at 30k was called out of context.
    expect(statedContextWindow({ id: 'qwen3-coder-plus' }, hosted)).toBeNull()
    expect(
      statedContextWindow({ id: 'qwen3-coder-plus', context_length: 262144 }, hosted)
    ).toBe(262144)
  })

  it("is planned for on a server of the user's own, never on a hosted one", () => {
    expect(guessIsPlannedFor(hosted)).toBe(false)
    // One that says nothing may cut a long prompt without a word.
    expect(guessIsPlannedFor(customProvider)).toBe(true)
    expect(guessIsPlannedFor({ base_url: 'http://llm-box:5001/v1' })).toBe(true)
    expect(guessIsPlannedFor({ provider: 'llamacpp' })).toBe(true)
  })
})

describe('contextIsResizable', () => {
  it('is true only where Jan sets the window at load', () => {
    expect(contextIsResizable('llamacpp')).toBe(true)
    expect(contextIsResizable('mlx')).toBe(true)
  })

  // janhq/jan#8760: raising ctx_len for a server-owned window changed nothing
  // that was sent, so the button could not help.
  it('is false for providers whose server owns the window', () => {
    expect(contextIsResizable('openai')).toBe(false)
    expect(contextIsResizable('my-vllm')).toBe(false)
    expect(contextIsResizable('')).toBe(false)
    expect(contextIsResizable(undefined)).toBe(false)
  })
})

describe('stoppedAtContextLimit', () => {
  it('is never a verdict against an unknown window', () => {
    // The old 32,768 guess called this an overflow on a 128k model.
    expect(stoppedAtContextLimit(30_000, null)).toBe(false)
  })

  it('recognises a stop at the edge of a known window', () => {
    expect(stoppedAtContextLimit(15_000, 16_384)).toBe(true)
    expect(stoppedAtContextLimit(16_384, 16_384)).toBe(true)
  })

  it('treats a stop well inside the window as an output cap', () => {
    expect(stoppedAtContextLimit(1_000, 16_384)).toBe(false)
    expect(stoppedAtContextLimit(30_000, 131_072)).toBe(false)
  })
})
