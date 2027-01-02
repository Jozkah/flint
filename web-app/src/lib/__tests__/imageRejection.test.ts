import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createCustomFetch } from '@/lib/model/customFetch'
import {
  IMAGE_REJECTED_STAND_IN,
  isImageInputRejection,
  stripImagePartsInBody,
} from '@/lib/model/imageRejection'

import { forgetUnreadable, isImageUnreadable } from '@/lib/model/unreadableImages'

const mockToastWarning = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { warning: mockToastWarning } }))

const PNG = 'data:image/png;base64,iVBORw0KGgo='

describe('isImageInputRejection', () => {
  it.each([
    'No endpoints found that support image input',
    'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj',
    'Invalid content type. image_url is only supported by certain models.',
    'Failed to deserialize the JSON body into the target type: messages[3]: unknown variant `image_url`, expected `text`',
    'This model does not support image inputs.',
    'Vision is not supported for this model',
    // LM Studio, vLLM, Mistral, Bedrock, Fireworks, Ollama, Groq and NVIDIA.
    'Model does not support images. Please use a model that does.',
    'google/gemma-3-1b-it is not a multimodal model',
    'At most 0 image(s) may be provided in one request.',
    'Image input is not enabled for this model',
    "This model doesn't support the image content block that you provided.",
    'Images are not supported for this model',
    'this model is missing data required for image input',
    "'messages.1' : for 'role:user' the following must be satisfied[('messages.1.content' : value must be a string)]",
    'messages.1.content: Input should be a valid string',
  ])('matches %j', (message) => {
    expect(isImageInputRejection(message)).toBe(true)
  })

  it.each([
    'Unsupported parameter: top_k',
    "This model's maximum context length is 8192 tokens",
    'All providers have been ignored.',
    'tools.0.name must be a string',
  ])('does not match %j', (message) => {
    expect(isImageInputRejection(message)).toBe(false)
  })
})

describe('stripImagePartsInBody', () => {
  it('replaces user images and flattens an all-text tool message', () => {
    const body: Record<string, unknown> = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: PNG } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: [
            { type: 'text', text: 'The tool returned 1 image.' },
            { type: 'image_url', image_url: { url: PNG, detail: 'auto' } },
          ],
        },
      ],
    }
    expect(stripImagePartsInBody(body)).toBe(2)
    const [user, tool] = body.messages as Array<{ content: unknown }>
    expect(user.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'text', text: IMAGE_REJECTED_STAND_IN },
    ])
    expect(tool.content).toBe(`The tool returned 1 image. ${IMAGE_REJECTED_STAND_IN}`)
    expect(JSON.stringify(body)).not.toContain('base64')
  })

  it('handles Anthropic, Responses and Gemini image parts', () => {
    const body: Record<string, unknown> = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                { type: 'text', text: 'ok' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
              ],
            },
          ],
        },
      ],
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: PNG }] }],
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }] }],
    }
    expect(stripImagePartsInBody(body)).toBe(3)
    const json = JSON.stringify(body)
    expect(json).not.toContain('AAAA')
    expect(json).not.toContain('input_image')
  })

  it('keeps the newest where a server takes only so many', () => {
    const shown = (n: number) => ({
      role: 'user',
      content: [
        { type: 'text', text: `picture ${n}` },
        { type: 'image_url', image_url: { url: `${PNG}${n}` } },
      ],
    })
    const body: Record<string, unknown> = { messages: [shown(1), shown(2), shown(3)] }
    expect(stripImagePartsInBody(body, 1)).toBe(2)
    const json = JSON.stringify(body)
    expect(json).not.toContain(`${PNG}1`)
    expect(json).not.toContain(`${PNG}2`)
    expect(json).toContain(`${PNG}3`)
  })

  it('leaves a body without images alone', () => {
    const body: Record<string, unknown> = {
      messages: [{ role: 'tool', content: [{ type: 'text', text: 'a' }] }],
    }
    expect(stripImagePartsInBody(body)).toBe(0)
    expect((body.messages as any)[0].content).toEqual([{ type: 'text', text: 'a' }])
  })
})

describe('createCustomFetch image input rejection', () => {
  const REJECTION = JSON.stringify({
    error: { message: 'No endpoints found that support image input', code: 404 },
  })
  const URL = 'https://openrouter.ai/api/v1/chat/completions'

  const json = (status: number, body: string) =>
    new Response(body, { status, headers: { 'content-type': 'application/json' } })

  const withImage = (): RequestInit => ({
    method: 'POST',
    body: JSON.stringify({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image_url', image_url: { url: PNG } },
          ],
        },
      ],
    }),
  })

  beforeEach(() => mockToastWarning.mockClear())

  it('retries once without images and returns the retry', async () => {
    const sent: Array<Record<string, any>> = []
    const baseFetch = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string))
      return sent.length === 1 ? json(404, REJECTION) : json(200, '{"ok":true}')
    }) as unknown as typeof globalThis.fetch

    const res = await createCustomFetch(baseFetch, {})(URL, withImage())

    expect(res.status).toBe(200)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(sent[0].messages[0].content[1].type).toBe('image_url')
    expect(sent[1].messages[0].content[1]).toEqual({
      type: 'text',
      text: IMAGE_REJECTED_STAND_IN,
    })
    await vi.waitFor(() => expect(mockToastWarning).toHaveBeenCalledTimes(1))
  })

  it.each([
    ['LM Studio', '{"error":"Model does not support images. Please use a model that does."}'],
    ['vLLM', '{"object":"error","message":"m is not a multimodal model","code":400}'],
    ['NVIDIA', '{"detail":[{"loc":["body","messages",0,"content"],"msg":"messages.0.content: Input should be a valid string"}]}'],
    ['a proxy', 'This model does not support image inputs.'],
  ])('reads the refusal of %s, whichever way it is put', async (_, refusal) => {
    let calls = 0
    const baseFetch = vi.fn(async () =>
      ++calls === 1 ? new Response(refusal, { status: 400 }) : json(200, '{"ok":true}')
    ) as unknown as typeof globalThis.fetch
    const res = await createCustomFetch(baseFetch, {})(URL, withImage())
    expect(res.status).toBe(200)
  })

  it('leaves out only the older images where the server takes one', async () => {
    const sent: string[] = []
    const baseFetch = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      sent.push(String(init!.body))
      return sent.length === 1
        ? json(400, '{"error":{"message":"At most 1 image(s) may be provided in one request."}}')
        : json(200, '{"ok":true}')
    }) as unknown as typeof globalThis.fetch
    const message = (n: number) => ({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: `${PNG}${n}` } }],
    })
    const body = JSON.stringify({ model: 'm', messages: [message(1), message(2)] })
    await createCustomFetch(baseFetch, {})(URL, { method: 'POST', body })
    expect(sent).toHaveLength(2)
    expect(sent[1]).not.toContain(`${PNG}1`)
    expect(sent[1]).toContain(`${PNG}2`)
  })

  it('does not retry when the request carried no images', async () => {
    const baseFetch = vi.fn(async () => json(404, REJECTION)) as unknown as typeof globalThis.fetch
    const res = await createCustomFetch(baseFetch, {})(URL, {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(404)
    expect(baseFetch).toHaveBeenCalledTimes(1)
  })

  it('surfaces the original error when the retry also fails', async () => {
    let calls = 0
    const baseFetch = vi.fn(async () => {
      calls++
      return calls === 1
        ? json(404, REJECTION)
        : json(400, JSON.stringify({ error: { message: 'something else' } }))
    }) as unknown as typeof globalThis.fetch
    const res = await createCustomFetch(baseFetch, {})(URL, withImage())
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(res.status).toBe(404)
    expect((await res.json()).error.message).toBe(
      'No endpoints found that support image input'
    )
    expect(mockToastWarning).not.toHaveBeenCalled()
  })
})

describe('a picture the server cannot read', () => {
  const REFUSAL = '{"error":{"message":"failed to decode base64 image payload"}}'
  const picture = (data: string) => ({
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${data.repeat(40)}` },
  })
  const step = (id: string, ...pictures: string[]) => [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: [{ type: 'text', text: `Read ${id}` }, ...pictures.map(picture)] },
  ]
  const MINE = { role: 'user', content: [{ type: 'text', text: 'like this' }, picture('MINE')] }
  /** A server that cannot read what holds BAD; keeps what it was sent. */
  const server = (model = 'm', busyAt = -1) => {
    const sent: string[] = []
    const fetch = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      sent.push(String(init!.body))
      const refused = sent.at(-1)!.includes('BADBAD')
      const busy = sent.length === busyAt
      return new Response(refused ? REFUSAL : busy ? '{"error":{"message":"slow down"}}' : '{"ok":true}', {
        status: refused ? 400 : busy ? 429 : 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as unknown as typeof globalThis.fetch
    const ask = (messages: unknown[]) =>
      createCustomFetch(fetch, {})('https://x.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model, messages }),
      })
    return { sent, ask }
  }

  beforeEach(() => {
    forgetUnreadable()
  })

  it.each([
    'failed to decode base64 image payload',
    'You uploaded an unsupported image. Please make sure your image is valid.',
    'Unsupported MIME type: image/gif',
    'Could not process image',
    'cannot identify image file <_io.BytesIO object>',
    'messages.0.content.1.image.source.base64: image exceeds 5 MB maximum',
  ])('is known by %j', (message) => expect(isImageUnreadable(message)).toBe(true))

  it.each([
    'This model does not support image inputs.',
    'At most 1 image(s) may be provided in one request.',
    'temperature is invalid',
    '<html><img src="/images/error.png">invalid gateway</html>',
    'The decoder prompt (length 9000) is longer than the maximum model length of 8192. For image inputs, the number of image tokens depends on the number of images.',
  ])('is not %j', (message) => expect(isImageUnreadable(message)).toBe(false))

  it('goes, the others stay, and no later turn is refused for it', async () => {
    const { sent, ask } = server()
    const first = [MINE, ...step('a', 'BAD')]
    expect((await ask(first)).status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain('MINE')
    expect(JSON.parse(sent[1]).messages[2].content).toMatch(/^Read a \(image omitted: the model's server/)
    expect((await ask([...first, { role: 'assistant', content: 'ok' }, ...step('b', 'GOOD')])).status).toBe(200)
    expect(sent).toHaveLength(3)
    expect(sent[2]).toContain('MINE')
    expect(sent[2]).toContain('GOOD')
  })

  const shown = (sent: string[], ...names: string[]) =>
    sent.map((body) => names.filter((name) => body.includes(name + name)).join())

  it('is told from those beside it and from those before', async () => {
    const { sent, ask } = server()
    // As the desktop sends them: what the tools of a run returned, behind the run.
    const hoisted = { role: 'user', content: [picture('ONE'), picture('BAD'), picture('TWO')] }
    expect((await ask([MINE, { role: 'assistant', content: 'read' }, hoisted])).status).toBe(200)
    expect(shown(sent, 'MINE', 'ONE', 'BAD', 'TWO')).toEqual([
      'MINE,ONE,BAD,TWO',
      'MINE,ONE,BAD',
      'MINE,ONE,TWO',
    ])
    await ask([MINE, { role: 'assistant', content: 'read' }, hoisted, { role: 'user', content: 'and?' }])
    expect(shown(sent, 'MINE', 'ONE', 'BAD', 'TWO').at(-1)).toBe('MINE,ONE,TWO')
  })

  it('goes alone where it is an old one, as after a restart', async () => {
    const { sent, ask } = server()
    const answer = await ask([...step('a', 'BAD'), ...step('b', 'GOOD')])
    expect(answer.status).toBe(200)
    expect(shown(sent, 'BAD', 'GOOD')).toEqual(['BAD,GOOD', 'BAD', 'GOOD'])
  })

  it('is known again under the mark for the prompt cache, and only to that model', async () => {
    const bad = { role: 'user', content: [{ ...picture('BAD'), cache_control: { type: 'ephemeral' } }] }
    const one = server()
    await one.ask([bad])
    const later = { role: 'user', content: [picture('BAD')] }
    await one.ask([later, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'and?' }])
    expect(shown(one.sent, 'BAD')).toEqual(['BAD', '', ''])
    const other = server('other')
    await other.ask([later])
    expect(shown(other.sent, 'BAD')[0]).toBe('BAD')
  })

  it('is not guessed from an answer that says nothing of it', async () => {
    const { sent, ask } = server('m', 2)
    const thread = [...step('a', 'BAD')]
    expect((await ask(thread)).status).toBe(400)
    expect(sent).toHaveLength(2)
    await ask(thread)
    expect(shown(sent, 'BAD')[2]).toBe('BAD')
  })
})
