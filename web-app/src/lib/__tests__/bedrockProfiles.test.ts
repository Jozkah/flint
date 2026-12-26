import { beforeEach, describe, expect, it, vi } from 'vitest'
import { generateText, streamText } from 'ai'
import type { ProviderObject } from '@janhq/core'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: { models: () => ({}) } }) },
}))

import { ModelFactory } from '../model-factory'
import { forgetQuirks } from '../model/serverQuirks'
import { predefinedProviders } from '@/constants/providers'

const MODEL = 'anthropic.claude-sonnet-5-5'

/** The names a request went to, in order. */
let asked: string[] = []
let signed: string[] = []

/** Amazon in one region: what it answers a name with, in its own words. */
function serves(...names: string[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const name = decodeURIComponent(/\/model\/([^/]+)\//.exec(String(input))![1])
      asked.push(name)
      const refuses = (message: string) =>
        new Response(JSON.stringify({ message }), {
          status: 400,
          headers: { 'content-type': 'application/json', 'x-amzn-errortype': 'ValidationException' },
        })
      if (names.includes(name)) {
        // A streamed reply comes in frames of Amazon's own; none of them matters here.
        if (String(input).endsWith('/converse-stream')) return new Response('')
        return new Response(
          JSON.stringify({
            output: { message: { role: 'assistant', content: [{ text: `I am ${name}` }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return name === MODEL
        ? refuses(
            `Invocation of model ID ${MODEL} with on-demand throughput isn’t supported. Retry your request with the ID or ARN of an inference profile that contains this model.`
          )
        : refuses('The provided model identifier is invalid.')
    })
  )
}

const modelIn = (region: string, id = MODEL) =>
  ModelFactory.createModel(
    id,
    {
      ...(predefinedProviders.find((p) => p.provider === 'bedrock') as unknown as ProviderObject),
      base_url: `https://bedrock-runtime.${region}.amazonaws.com`,
    } as ProviderObject,
    {}
  )

const says = async (region: string, id = MODEL) =>
  (await generateText({ model: await modelIn(region, id), prompt: 'hello', maxRetries: 0 })).text

beforeEach(() => {
  forgetQuirks()
  asked = []
  signed = []
  invoke.mockReset()
  invoke.mockImplementation(async (_cmd: string, args: { url: string }) => {
    signed.push(decodeURIComponent(/\/model\/([^/]+)\//.exec(args.url)![1]))
    return { authorization: 'AWS4-HMAC-SHA256 x', 'x-amz-date': '20260101T000000Z' }
  })
})

describe('a model Bedrock serves only under the name of a profile', () => {
  it('answers, although it was asked for by its plain name', async () => {
    serves(`us.${MODEL}`)
    expect(await says('us-east-1')).toBe(`I am us.${MODEL}`)
    expect(asked).toEqual([MODEL, `us.${MODEL}`])
    // The signature covers the address.
    expect(signed).toEqual(asked)
  })

  it('is called by that name from then on', async () => {
    serves(`us.${MODEL}`)
    await says('us-east-1')
    asked = []
    await says('us-east-1')
    expect(asked).toEqual([`us.${MODEL}`])
  })

  it('is found for a streamed reply too', async () => {
    serves(`us.${MODEL}`)
    const { fullStream } = streamText({
      model: await modelIn('us-east-1'),
      prompt: 'hello',
      maxRetries: 0,
      onError: () => {},
    })
    for await (const _ of fullStream);
    expect(asked).toEqual([MODEL, `us.${MODEL}`])
  })

  it.each([
    ['us-west-2', 'us'],
    ['us-gov-west-1', 'us'],
    ['eu-central-1', 'eu'],
    ['ca-central-1', 'ca'],
    ['ap-northeast-1', 'jp'],
    ['ap-southeast-2', 'au'],
    ['ap-south-1', 'in'],
  ])('stays in the part of the world its endpoint is in: %s', async (region, prefix) => {
    serves(`${prefix}.${MODEL}`)
    expect(await says(region)).toBe(`I am ${prefix}.${MODEL}`)
  })

  it('is found under the older name for all of Asia', async () => {
    serves(`apac.${MODEL}`)
    expect(await says('ap-northeast-1')).toBe(`I am apac.${MODEL}`)
    expect(asked).toEqual([MODEL, `jp.${MODEL}`, `apac.${MODEL}`])
  })

  it.each(['sa-east-1', 'ap-southeast-1', 'us-east-1'])(
    'is never sent around the world unasked: %s',
    async (region) => {
      serves(`global.${MODEL}`)
      await expect(says(region)).rejects.toThrow(/on-demand throughput/)
      expect(asked).not.toContain(`global.${MODEL}`)
    }
  )

  it('can be named by the user as they please', async () => {
    serves(`global.${MODEL}`)
    expect(await says('sa-east-1', `global.${MODEL}`)).toBe(`I am global.${MODEL}`)
    expect(asked).toEqual([`global.${MODEL}`])
  })
})

it('leaves a model that answers by its plain name alone', async () => {
  serves(MODEL)
  expect(await says('eu-west-2')).toBe(`I am ${MODEL}`)
  expect(asked).toEqual([MODEL])
})

it('leaves every other refusal alone', async () => {
  serves()
  await expect(says('us-east-1', 'no.such-model')).rejects.toThrow(/identifier is invalid/)
  expect(asked).toEqual(['no.such-model'])
})
