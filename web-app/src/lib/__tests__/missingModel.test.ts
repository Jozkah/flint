/**
 * Services shut models down every few weeks. What they then answer is a status
 * with a link for developers, or "Function '1ae…': Not found for account", and
 * nobody could tell from it that picking another model is all there is to do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Chat,
  cowork,
  net,
  room,
  says as asks,
  selects,
  subagent,
  type Service,
} from '@/test/surfaces'
import { answers, httpError, refuses, scripted } from '@/test/scriptedServer'
import type { Reply } from '@/test/scriptedServer'
import { shouldFallback } from '../fallbackChain'
import { isMissingModel } from '../model/missingModel'

const hosted: Service = {
  provider: 'my-gateway',
  base_url: 'https://gateway.example/v1',
  model: 'gpt-5',
}
const GONE =
  'The model `gpt-5` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations'
const PLAIN = /doesn.t offer gpt-5/

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const MISSING = [
  GONE,
  'The model `gpt-4-32k` does not exist or you do not have access to it.',
  'The model `gemma2-9b-it` has been decommissioned and is no longer supported. Please refer to https://console.groq.com/docs/deprecations for a recommendation on which model to use instead.',
  'model: claude-3-5-haiku-latest',
  'model: claude-sonnet-4-5 was not found. It was retired on 2026-11-30. See https://platform.claude.com/docs/en/about-claude/model-deprecations',
  'models/gemini-3.0-flash is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.',
  'This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use a newer model for the latest features and improvements.',
  "Function 'ac74040f-9fc9-4c5e-ac74-279ba5161d69': Not found for account 'sxpm0VR'",
  "The model 'deepseek-ai/deepseek-v3.1' has reached its end of life on 2026-07-01T00:00:00Z and is no longer available.",
  'No endpoints found for meta-llama/llama-4-maverick.',
  'meta-llama/llama-9 is not a valid model ID',
  'Invalid model: mistral-tiny',
  "Invalid model 'sonar-medium-online'. Permitted models can be found in the documentation at https://docs.perplexity.ai/docs/getting-started/models.",
  '/chat/completions: Invalid model name passed in model=gpt-9. Call `/v1/models` to view available models for your key.',
  'Model Not Exist',
  'Not found the model kimi-k2.7-code or Permission denied',
  'Unable to access model deepseek-ai/DeepSeek-V3.1. Please visit https://api.together.ai/models to view the list of supported models.',
  'Model not found, inaccessible, and/or not deployed',
  "The requested model 'Qwen/Qwen3-4B' is not supported by any provider you have enabled.",
  'The requested model is not supported.',
  "model 'command-r-plus' was removed on September 15, 2025. See https://docs.cohere.com/docs/deprecations for details.",
  'Unknown Model, please check the model code.',
  "invalid params, unknown model 'minimax-h3' (2013)",
  'The provided model identifier is invalid.',
  'This model version has reached the end of its life. Please refer to the AWS documentation for more details.',
  'Invocation of model ID anthropic.claude-opus-5 with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.',
  "model 'llama3' not found, try pulling it first",
  'The model `qwen` does not exist.',
  'The API deployment for this resource does not exist. If you created the deployment within the last 5 minutes, please wait a moment and try again.',
]

describe('what a missing model sounds like', () => {
  it.each(MISSING)('%s', (said) => {
    expect(isMissingModel(said)).toBe(true)
  })

  it.each([
    'No endpoints found that support tool use. Try disabling "search".',
    'No endpoints found that support image input',
    'No endpoints found matching your data policy (Free model training).',
    "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    '`temperature` is deprecated for this model.',
    'Function tools with reasoning_effort are not supported for gpt-5.6 in /v1/chat/completions.',
    "This model's maximum context length is 8192 tokens",
    'The model is overloaded. Please try again later.',
    'model runner has unexpectedly stopped',
    'registry.ollama.ai/library/gemma3:4b does not support tools',
    'This model does not support image input',
    'The model produced output that does not match the expected peg-native format',
    'tool "look" does not exist',
    'Previous response with id resp_1 not found.',
    "Item with id 'rs_1' not found. Items are not persisted when `store` is set to false.",
    '404 page not found',
    'File not found: model.gguf',
    'No running session found for model: qwen3',
    'The model kept writing replies that its server could not read.',
  ])('and not: %s', (said) => {
    expect(isMissingModel(said)).toBe(false)
  })
})

describe('a model its service has shut down', () => {
  const server = (refusal: Reply) => {
    selects(hosted)
    const it = scripted([], () => refusal)
    net.fetch = it.fetch
    return it
  }

  it.each<[string, Reply]>([
    ['OpenAI', httpError(404, GONE)],
    ['vLLM', refuses({ object: 'error', message: 'The model `gpt-5` does not exist.', code: 404 })],
  ])('is named in a chat, with what to do and the words of the service (%s)', async (_, refusal) => {
    const { sent } = server(refusal)
    const chat = new Chat()
    await chat.say('hi')
    expect(chat.error?.message).toMatch(PLAIN)
    expect(chat.error?.message).toMatch(/has been deprecated|does not exist/)
    expect(sent).toHaveLength(1)
  })

  it('is named by a Cowork run', async () => {
    server(httpError(404, GONE))
    const { outcome } = await cowork([asks('tidy up')])
    expect(outcome.stoppedBy).toBe('error')
    expect(outcome.errorText).toMatch(PLAIN)
    expect(outcome.errorText).toContain(GONE)
  })

  it('is named by a subagent to the agent that sent it', async () => {
    server(httpError(404, GONE))
    const { output } = await subagent(hosted)
    expect(output).toMatch(PLAIN)
    expect(output).toContain(GONE)
  })

  it('is named in a room', async () => {
    server(httpError(404, GONE))
    const [[status, said]] = await room(hosted)
    expect(status).toBe('failed')
    expect(said).toMatch(PLAIN)
    expect(said).toContain(GONE)
  })
})

describe('with other models to fall back on', () => {
  it.each(MISSING)('moves on to the next: %s', (said) => {
    expect(shouldFallback(Object.assign(new Error(said), { statusCode: 404 }))).toBe(true)
    expect(shouldFallback(said)).toBe(true)
  })
})

it('leaves the words of every other failure alone', async () => {
  selects(hosted)
  net.fetch = scripted([], () => httpError(400, 'Something else is wrong')).fetch
  const chat = new Chat()
  await chat.say('hi')
  expect(chat.error?.message).toBe('Something else is wrong')
  net.fetch = scripted([answers('fine')]).fetch
  expect(await chat.say('and now?')).toBe('fine')
})
