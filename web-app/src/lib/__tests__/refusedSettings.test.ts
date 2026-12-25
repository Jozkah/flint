/**
 * Servers of the same protocol take different settings, and refuse the whole
 * request over one they do not. The message is answered all the same, without
 * what was refused and with everything else, and the next one is not refused.
 *
 * The refusals are the providers' own words.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { net } from '@/test/surfaces'
import { generateText, type LanguageModel } from 'ai'
import { toast } from 'sonner'
import { forgetQuirks } from '../model/serverQuirks'
import { ModelFactory } from '../model-factory'

type Body = Record<string, unknown> & { max_tokens?: number }

const openai = (message: string, param: string | null = null) => ({
  error: { message, type: 'invalid_request_error', param, code: null },
})
const forbidden = (key: string, msg = 'Extra inputs are not permitted') => ({
  detail: [{ type: 'extra_forbidden', loc: ['body', key], msg, input: 40 }],
})

/** A server that answers unless `refuses` has something to say about the request. */
function serve(refuses: (body: Body) => unknown, status = 400) {
  const sent: Body[] = []
  let refused = 0
  net.fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body
    sent.push(body)
    const complaint = refuses(body)
    if (complaint) {
      refused++
      return new Response(JSON.stringify(complaint), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    }
    const claudes = String(url).endsWith('/messages')
    return new Response(
      JSON.stringify(
        claudes
          ? {
              id: 'm', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'fine' }], usage: { input_tokens: 1, output_tokens: 1 },
            }
          : {
              id: 'r', object: 'chat.completion', created: 1, model: 'm',
              choices: [{ index: 0, message: { role: 'assistant', content: 'fine' }, finish_reason: 'stop' }],
            }
      ),
      { headers: { 'content-type': 'application/json' } }
    )
  }) as unknown as typeof fetch
  return { sent, refused: () => refused }
}

const settings = { temperature: 0.7, top_p: 0.9, top_k: 40, presence_penalty: 0.1 }

async function modelOf(over: Record<string, unknown> = {}, parameters: Body = settings) {
  const id = String(over.id ?? 'house-model')
  return ModelFactory.createModel(
    id,
    {
      provider: 'my-gateway',
      active: true,
      api_key: 'k',
      base_url: 'https://llm.example.com/v1',
      settings: [],
      models: [{ id, capabilities: ['tools'] }],
      ...over,
    } as never,
    parameters
  ) as Promise<LanguageModel>
}
const ask = async (model: LanguageModel, more: Record<string, unknown> = {}) =>
  (await generateText({ model, prompt: 'hi', maxRetries: 0, ...more })).text

beforeEach(() => {
  forgetQuirks()
  vi.mocked(toast.warning).mockClear()
})

describe('a setting the server does not take', () => {
  it.each([
    ['OpenAI', 'temperature', openai("Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.", 'temperature')],
    ['OpenAI', 'top_k', openai('Unrecognized request argument supplied: top_k')],
    ['OpenAI', 'top_k', openai("Unknown parameter: 'top_k'.", 'top_k')],
    ['Gemini', 'top_k', [{ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "top_k": Cannot find field.', status: 'INVALID_ARGUMENT' } }]],
    ['a FastAPI server', 'top_k', forbidden('top_k')],
    ['Mistral', 'top_k', { object: 'error', message: forbidden('top_k'), type: 'invalid_request_error', param: null, code: null }],
    ['Mistral on Azure', 'presence_penalty', { error: "Extra parameters ['presence_penalty'] are not allowed when extra-parameters is not set or set to be 'error'." }],
    ['LiteLLM', 'temperature', openai("litellm.UnsupportedParamsError: gpt-5 models (including gpt-5-codex) don't support temperature=0.7. Only temperature=1 is supported.")],
    ['LiteLLM', 'top_k', openai("litellm.UnsupportedParamsError: openai does not support parameters: ['top_k'], for model=gpt-6. To drop these, set `litellm.drop_params=True`")],
    ['Grok', 'presence_penalty', { code: 'Client specified an invalid argument', error: 'Argument not supported on this model: presencePenalty' }],
    ['Kimi', 'temperature', openai('invalid temperature: only 1 is allowed for this model')],
  ])('is left out for %s (%s)', async (_who, key, refusal) => {
    const server = serve((body) => key in body && refusal)
    const model = await modelOf()
    expect(await ask(model)).toBe('fine')
    expect(server.refused()).toBe(1)
    const { [key]: _gone, ...rest } = settings as Body
    expect(server.sent[1]).toMatchObject(rest)
    expect(server.sent[1]).not.toHaveProperty(key)
    // Known from here on, whichever model object it is asked through.
    expect(await ask(await modelOf())).toBe('fine')
    expect(server.refused()).toBe(1)
  })

  it('is left out one after the other when there are several', async () => {
    const server = serve((body) => {
      const key = ['top_k', 'temperature', 'presence_penalty'].find((k) => k in body)
      return key && openai(`Unsupported parameter: '${key}' is not supported with this model.`, key)
    })
    expect(await ask(await modelOf())).toBe('fine')
    expect(server.sent.at(-1)).toMatchObject({ top_p: 0.9 })
  })

  it('is left out for a server that speaks the protocol of Claude', async () => {
    const claude = { provider: 'claude-gateway', api_type: 'anthropic', id: 'some-model' }
    const server = serve(
      (body) =>
        'temperature' in body && {
          type: 'error',
          error: { type: 'invalid_request_error', message: '`temperature` is deprecated for this model.' },
        }
    )
    expect(await ask(await modelOf(claude, { temperature: 0.7 }))).toBe('fine')
    expect(server.refused()).toBe(1)
  })

  it('tells the user, once, which of their settings had no effect', async () => {
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] })
    serve((body) => 'top_k' in body && openai('Unrecognized request argument supplied: top_k'))
    await ask(await modelOf())
    await ask(await modelOf())
    await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(vi.mocked(toast.warning).mock.calls[0])).toContain('top_k')
    vi.useRealTimers()
  })

  it('is not guessed from what a refusal quotes of the conversation', async () => {
    const quoted = {
      detail: [
        {
          type: 'string_type', loc: ['body', 'messages', 0, 'content'],
          msg: 'Input should be a valid string', input: "what does 'temperature' mean, and top_k?",
        },
      ],
    }
    const server = serve(() => quoted, 422)
    await expect(ask(await modelOf())).rejects.toThrow()
    expect(server.sent).toHaveLength(1)
  })

  it('is the only one left out where the refusal quotes the whole request in its words', async () => {
    // vLLM prints Python's own description of the error.
    const quoting = (body: Body) =>
      `2 validation errors: {'type': 'value_error', 'loc': ('body',), 'msg': 'Value error', 'input': ${JSON.stringify(
        body
      ).replace(/"/g, "'").replace(/}$/, `, 'note': "it's {["}`)}, 'ctx': {'error': ValueError()}}, {'loc': ('body', 'top_k'), 'msg': 'must be -1'}`
    const server = serve((body) => 'top_k' in body && { object: 'error', message: quoting(body), type: 'BadRequestError', code: 400 })
    expect(await ask(await modelOf())).toBe('fine')
    expect(server.sent[1]).not.toHaveProperty('top_k')
    expect(server.sent[1]).toMatchObject({ temperature: 0.7, top_p: 0.9, presence_penalty: 0.1 })
  })

  it('is back when leaving it out was no help', async () => {
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ['Date'] })
    let broken = true
    const server = serve(() => broken && openai('Could not template the request (got temperature=0.7, top_p=0.9)'))
    await expect(ask(await modelOf())).rejects.toThrow(/template/)
    broken = false
    expect(await ask(await modelOf())).toBe('fine')
    expect(server.sent.at(-1)).toMatchObject(settings)
    await vi.dynamicImportSettled()
    expect(toast.warning).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it.each([400, 404, 502])('is never where a conversation may go (%s)', async (status) => {
    // OpenRouter's own words for any trouble further on.
    const failed = { error: { message: 'Provider returned error', code: status, metadata: { provider_name: 'Azure', raw: 'upstream trouble' } }, user_id: 'user_1' }
    const server = serve(() => failed, status)
    const routing = { data_collection: 'deny', only: ['azure'] }
    const over = { provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1' }
    const model = await modelOf(over, { openrouter_provider: JSON.stringify(routing) })
    await expect(ask(model)).rejects.toThrow()
    await expect(ask(model)).rejects.toThrow()
    expect(server.sent.map((body) => body.provider)).toEqual(server.sent.map(() => routing))
  })
})

describe('a reply cap the server does not take', () => {
  const nvidia = { detail: [{ type: 'less_than_equal', loc: ['body', 'max_tokens'], msg: 'Input should be less than or equal to 4096', input: 32000, ctx: { le: 4096 } }] }
  it.each([
    ['OpenAI', 16384, openai('max_tokens is too large: 32000. This model supports at most 16384 completion tokens, whereas you provided 32000.', 'max_tokens')],
    ['Groq', 8192, openai('`max_tokens` must be less than or equal to `8192`, the maximum value for `max_tokens` is less than the `context_window` for this model')],
    ['DeepSeek', 8192, openai('Invalid max_tokens value, the valid range of max_tokens is [1, 8192]')],
    ['Qwen', 8192, openai('Range of max_tokens should be [1,8192]')],
    ['NVIDIA', 4096, nvidia],
    ['Cohere', 4096, { message: 'max tokens must be less than or equal to 4096, the maximum output for this model - received 32000.' }],
    ['Bedrock', 4096, { message: 'The maximum tokens you requested exceeds the model limit of 4096. Try again with a maximum tokens value that is lower than 4096.' }],
    ['a dated model', 16384, openai('max_tokens is too large: 32000. house-model-2025-04-14 supports at most 16,384 completion tokens.')],
  ])('is lowered to what %s allows', async (_who, most, refusal) => {
    const server = serve((body) => (body.max_tokens ?? 0) > most && refusal)
    expect(await ask(await modelOf({}, { ...settings, max_tokens: 32000 }))).toBe('fine')
    expect(server.sent[1]).toMatchObject({ ...settings, max_tokens: most })
    expect(await ask(await modelOf({}, { max_tokens: 32000 }))).toBe('fine')
    expect(await ask(await modelOf({}, { max_tokens: 200 }))).toBe('fine')
    expect(server.refused()).toBe(1)
    expect(server.sent.at(-1)).toMatchObject({ max_tokens: 200 })
  })

  it('is lowered for a server that speaks the protocol of Claude', async () => {
    const server = serve(
      (body) =>
        body.max_tokens! > 8192 && {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens for claude-3-5-sonnet-20241022',
          },
        }
    )
    const claude = { provider: 'claude-gateway', api_type: 'anthropic', id: 'some-model' }
    expect(await ask(await modelOf(claude, {}), { maxOutputTokens: 32000 })).toBe('fine')
    expect(server.sent[1]).toMatchObject({ max_tokens: 8192 })
  })

  it('is not taken from the status of a refusal that names none', async () => {
    for (const refusal of [
      { error: { message: 'max_tokens is too large for this model', code: 400 } },
      { error: { message: 'max_tokens is too large for this model', code: '1214' }, status: 422 },
      'HTTP 400: max_tokens is too large for this model',
    ]) {
      forgetQuirks()
      const server = serve((body) => 'max_tokens' in body && refusal)
      expect(await ask(await modelOf({}, { max_tokens: 32000 }))).toBe('fine')
      expect(server.sent[1]).not.toHaveProperty('max_tokens')
    }
    // Claude's API takes no request without one: what everybody else asks for, then.
    const claude = { provider: 'claude-gateway', api_type: 'anthropic', id: 'some-model' }
    const server = serve(
      (body) => body.max_tokens! > 4096 && { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens is too large' } }
    )
    expect(await ask(await modelOf(claude, {}), { maxOutputTokens: 32000 })).toBe('fine')
    expect(server.sent[1]).toMatchObject({ max_tokens: 4096 })
  })

  it('goes by its other name where the server asks for that', async () => {
    const server = serve(
      (body) =>
        'max_tokens' in body &&
        openai("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", 'max_tokens')
    )
    expect(await ask(await modelOf({}, { max_tokens: 900 }))).toBe('fine')
    expect(server.sent[1]).toMatchObject({ max_completion_tokens: 900 })
    expect(await ask(await modelOf({}, { max_tokens: 900 }))).toBe('fine')
    expect(server.refused()).toBe(1)
  })

  it('stays as it is when the conversation is what is too long', async () => {
    const server = serve(() =>
      openai("This model's maximum context length is 32768 tokens. However, you requested 40000 tokens (30000 in the messages, 10000 in the completion). Please reduce the length of the messages or completion.")
    )
    await expect(ask(await modelOf({}, { max_tokens: 10000 }))).rejects.toThrow(/maximum context length/)
    expect(server.sent).toHaveLength(1)
  })
})
