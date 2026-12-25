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
import wordings from '../model/missingModel.fixtures.json'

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

const MISSING = wordings.missing

describe('what a missing model sounds like', () => {
  it.each(MISSING)('%s', (said) => {
    expect(isMissingModel(said)).toBe(true)
  })

  it.each(wordings.other)('and not: %s', (said) => {
    expect(isMissingModel(said)).toBe(false)
  })
})

// A second for 40,000 digits, and four times that for twice as many.
it('is looked for in no time, whatever the words are', () => {
  const from = performance.now()
  for (const long of ['1'.repeat(200_000), 'model 1'.repeat(30_000)]) {
    expect(isMissingModel(`The model ${long}`)).toBe(false)
  }
  expect(performance.now() - from).toBeLessThan(1_000)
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
