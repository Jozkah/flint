import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateText, jsonSchema, streamText, tool, type LanguageModel } from 'ai'
import type { LanguageModelV3 } from '@ai-sdk/provider'
import {
  answers,
  brief,
  calls,
  circles,
  circlingThought,
  completes,
  delta,
  drops,
  httpError,
  ponders,
  repeat,
  says,
  sends,
  serverOf,
  settled,
  slowly,
  thinks,
  unreachable,
  used,
  type Reply,
} from '@/test/scriptedServer'
import { i18n } from '@/i18n/react-i18next-compat'
import { continuePrompt } from '@/lib/chat/transport/continuation'
import { isContextLengthError } from '@/lib/compaction'
import { estimateTokens } from '@/lib/context-manager'
import { serverReportedLimit } from '@/lib/contextLimitRecovery'
import { failureFacts } from '@/lib/runRetry'
import { patientFor } from '../patientFor'
import {
  forgetServers,
  listening,
  withPatience,
  type Patience,
  type PatienceHooks,
} from '../patientModel'

const write = tool({
  description: 'write a file',
  inputSchema: jsonSchema<{ path: string }>({
    type: 'object',
    properties: { path: { type: 'string' } },
  }),
})

type Read = {
  text: string
  /** The pieces the text came in. */
  pieces: string[]
  /** Every part, by kind, consecutive repeats folded. */
  kinds: string[]
  toolCalls: { id: string; input: unknown }[]
  finishReason: string | undefined
  error: unknown
  tookMs: number
}

/** Reads a reply the way every surface does: to the end, errors included. */
async function read(
  model: LanguageModel,
  opts: { signal?: AbortSignal; maxRetries?: number } = {}
): Promise<Read> {
  const started = Date.now()
  const out: Read = {
    text: '',
    pieces: [],
    kinds: [],
    toolCalls: [],
    finishReason: undefined,
    error: undefined,
    tookMs: 0,
  }
  try {
    const result = streamText({
      model,
      prompt: 'go',
      tools: { write },
      abortSignal: opts.signal,
      maxRetries: opts.maxRetries ?? 0,
      onError: () => {},
    })
    for await (const part of result.fullStream) {
      if (out.kinds.at(-1) !== part.type) out.kinds.push(part.type)
      if (part.type === 'text-delta') {
        out.text += part.text
        out.pieces.push(part.text)
      }
      if (part.type === 'tool-call') {
        out.toolCalls.push({ id: part.toolCallId, input: part.input })
      }
      if (part.type === 'finish') out.finishReason = part.finishReason
      if (part.type === 'error') out.error = part.error
    }
  } catch (error) {
    out.error = error
  }
  out.tookMs = Date.now() - started
  return out
}

/** A server this session has heard from, unless a test says otherwise. */
const patient = (model: LanguageModel, over: Patience = {}) =>
  withPatience(model, { forMs: 5 * 60_000, resume: 'user-turn', ...over })

const said = (sent: { messages: { role: string; content: unknown }[] }) =>
  sent.messages.map((m) => {
    const content = m.content as string | { text?: string }[]
    return `${m.role}: ${typeof content === 'string' ? content : content.map((c) => c.text).join('')}`
  })

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a server that is down', () => {
  it('is sent the request again when it could not be reached', async () => {
    const s = serverOf([unreachable(), unreachable(), answers('hello')])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'hello',
      finishReason: 'stop',
      error: undefined,
    })
    expect(s.sent).toHaveLength(3)
  })

  it('is waited for through a restart that takes a minute', async () => {
    const s = serverOf([...repeat(7, httpError(503, 'Service Unavailable')), answers('back')])
    const out = await settled(read(patient(s.model)))
    expect(out.text).toBe('back')
    expect(out.tookMs).toBeGreaterThan(30_000)
    // Backing off, not hammering a server that is trying to start.
    expect(s.sent).toHaveLength(8)
  })

  it('is given up on when it stays down, with its own words', async () => {
    const s = serverOf([httpError(503, 'Service Unavailable')])
    const out = await settled(read(patient(s.model, { forMs: 60_000 })))
    expect(failureFacts(out.error)).toMatchObject({
      status: 503,
      message: 'Service Unavailable',
      retried: true,
    })
    expect(out.tookMs).toBeLessThanOrEqual(61_000)
  })

  it('is waited for from when it failed, however long the request had taken', async () => {
    const s = serverOf([slowly(100_000, httpError(502, 'Bad Gateway')), answers('ok')])
    expect((await settled(read(patient(s.model, { forMs: 60_000 })))).text).toBe('ok')
  })

  it('is not waited for a second time by the layer above', async () => {
    const alone = serverOf([httpError(503, 'down')])
    await settled(read(patient(alone.model, { forMs: 20_000 })))
    vi.setSystemTime(0)
    const retried = serverOf([httpError(503, 'down')])
    // The SDK's own two retries would each start the whole wait again.
    const out = await settled(read(patient(retried.model, { forMs: 20_000 }), { maxRetries: 2 }))
    expect(out.tookMs).toBeLessThanOrEqual(21_000)
  })

  it('is given up on quickly when it has never answered: the address may be wrong', async () => {
    const s = serverOf([unreachable()])
    const out = await settled(read(patient(s.model, { server: 'typo' })))
    expect(s.sent).toHaveLength(3)
    expect(out.tookMs).toBeLessThan(10_000)
    // Once it has answered, even with an error, it is known to be there.
    const known = serverOf([answers('hi'), ...repeat(6, unreachable()), answers('again')])
    const model = patient(known.model, { server: 'real' })
    await settled(read(model))
    expect((await settled(read(model))).text).toBe('again')
  })

  it('is given up on quickly when another model is there to ask instead', async () => {
    const s = serverOf([httpError(503, 'down')])
    const out = await settled(read(patient(s.model, { fallback: true })))
    expect(s.sent).toHaveLength(3)
    expect(out.tookMs).toBeLessThan(10_000)
    // Not once its reply has begun: nobody else can finish that.
    const begun = serverOf([
      drops([says('Half of')]),
      ...repeat(5, httpError(503, 'down')),
      sends(says('of it'), delta({}, 'stop')),
    ])
    expect((await settled(read(patient(begun.model, { fallback: true })))).text).toBe('Half of it')
  })

  it('is asked again when it says to, not sooner', async () => {
    const s = serverOf([httpError(429, 'slow down', { 'retry-after': '40' }), answers('ok')])
    const out = await settled(read(patient(s.model)))
    expect(out.text).toBe('ok')
    expect(s.sent[1].at - s.sent[0].at).toBeGreaterThanOrEqual(40_000)
  })

  it('stops being waited for the moment the user presses Stop', async () => {
    const s = serverOf([httpError(503, 'down')])
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 10_000)
    const out = await settled(read(patient(s.model), { signal: stop.signal }))
    expect(out.tookMs).toBeLessThanOrEqual(10_500)
    const asked = s.sent.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(s.sent).toHaveLength(asked)
  })

  it('is waited for by calls that do not stream too', async () => {
    const s = serverOf([unreachable(), httpError(502, 'Bad Gateway'), completes('title')])
    const out = await settled(
      generateText({ model: patient(s.model), prompt: 'name it', maxRetries: 0 })
    )
    expect(out.text).toBe('title')
  })

  it('tells whoever listens that it is waiting, and when that is over', async () => {
    const s = serverOf([httpError(503, 'down'), answers('ok')])
    const heard: (string | null)[] = []
    await settled(
      read(listening(patient(s.model), { onWait: (w) => heard.push(w && w.reason) }))
    )
    expect(heard).toEqual(['down', null])
  })
})

describe('a reply that comes in', () => {
  it('is shown word by word, each once it is whole', async () => {
    const s = serverOf([
      sends(says('The la'), says('mp was l'), says('it'), says('. Then'), delta({}, 'stop')),
    ])
    const out = await settled(read(patient(s.model)))
    expect(out.pieces).toEqual(['The ', 'lamp was ', 'lit. ', 'Then'])
  })

  it('is shown to its last word before anything else is', async () => {
    const s = serverOf([
      sends(says('Let me'), calls('call_1', 'write', '{"path":"a"}'), delta({}, 'tool_calls')),
    ])
    const out = await settled(read(patient(s.model)))
    expect(out.text).toBe('Let me')
    expect(out.kinds.lastIndexOf('text-delta')).toBeLessThan(out.kinds.indexOf('tool-input-start'))
  })

  it('waits for no space where there is none', async () => {
    for (const [reply, first] of [
      ['灯塔很高', '灯塔很高'],
      ['a'.repeat(50), 'a'.repeat(50)],
    ]) {
      const s = serverOf([sends(says(reply), says('b'), delta({}, 'stop'))])
      expect((await settled(read(patient(s.model)))).pieces).toEqual([first, 'b'])
    }
  })
})

describe('a failure that another try cannot fix', () => {
  it('is reported after exactly one request', async () => {
    for (const reply of [
      httpError(400, 'bad request'),
      httpError(401, 'Incorrect API key provided'),
      httpError(404, 'no such model'),
      httpError(429, 'You exceeded your current quota, please check your plan and billing details.'),
      httpError(429, 'too many requests', { 'retry-after': '3600' }),
      httpError(501, 'This server does not support tools'),
      unreachable('llm-host:443 could not connect: invalid peer certificate [certificate: expired]'),
      // A length refusal is for the layer that can shorten the conversation.
      httpError(400, "This model's maximum context length is 4096 tokens"),
      sends({ error: { message: 'the request exceeds the available context size (4096 tokens)' } }),
    ]) {
      const s = serverOf([reply])
      const out = await settled(read(patient(s.model)))
      expect(out.error, String(out.error)).toBeDefined()
      expect(s.sent, String(out.error)).toHaveLength(1)
    }
  })

  it('gets a few quick tries when it only might not repeat', async () => {
    const s = serverOf([httpError(500, 'Internal Server Error')])
    const out = await settled(read(patient(s.model)))
    expect(s.sent).toHaveLength(3)
    expect(out.tookMs).toBeLessThan(10_000)
  })

  it('includes what a server on this machine says of the request, not that it is busy', async () => {
    const broken = serverOf([httpError(500, 'failed to parse grammar')])
    await settled(read(patient(broken.model, { local: true })))
    // Each try would run the whole prompt again.
    expect(broken.sent).toHaveLength(1)
    const loading = serverOf([...repeat(4, httpError(503, 'Loading model')), answers('up')])
    expect((await settled(read(patient(loading.model, { local: true })))).text).toBe('up')
  })
})

// The SDK reads one shape of error body. Of every other it kept the status line:
// the user saw "Bad Request", and nothing knew that the prompt was too long.
describe('what a server says of a failed request', () => {
  const refused = (body: unknown, status = 400, statusText = 'Bad Request') =>
    serverOf([
      () =>
        new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status,
          statusText,
        }),
    ])
  const tooLong =
    'Trying to keep the first 5291 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough.'
  const overWindow =
    "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens"

  it.each([
    ['LM Studio', { error: tooLong }, tooLong],
    ['vLLM', { object: 'error', message: overWindow, type: 'BadRequestError', code: 400 }, overWindow],
    ['FastAPI', { detail: overWindow }, overWindow],
    [
      'OpenRouter, of the provider behind it',
      {
        error: {
          message: 'Provider returned error',
          code: 400,
          metadata: { provider_name: 'X', raw: JSON.stringify({ error: { message: overWindow } }) },
        },
      },
      overWindow,
    ],
    ['a proxy, in plain text', overWindow, overWindow],
  ])('is its message: %s', async (_who, body, words) => {
    const s = refused(body)
    const { error } = await settled(read(patient(s.model)))
    expect((error as Error).message).toBe(words)
    expect(isContextLengthError(error)).toBe(true)
    expect(s.sent).toHaveLength(1)
  })

  it('is its message inside a stream too', async () => {
    const s = serverOf([sends({ error: tooLong })])
    const { error } = await settled(read(patient(s.model)))
    expect((error as Error).message).toBe(tooLong)
    expect(isContextLengthError(error)).toBe(true)
  })

  it('stays the status line when the body is a page or empty', async () => {
    for (const body of ['<html><head><title>501</title></head></html>', '']) {
      const { error } = await settled(
        read(patient(refused(body, 501, 'Not Implemented').model))
      )
      expect((error as Error).message).toBe('Not Implemented')
    }
  })
})

describe('a connection that drops', () => {
  it('while the model thinks costs nothing but the thinking', async () => {
    const s = serverOf([drops([thinks('let me see')]), answers('done')])
    const out = await settled(read(patient(s.model)))
    expect(out).toMatchObject({ text: 'done', finishReason: 'stop', error: undefined })
    // The first block of thinking is closed, not left open under the reply.
    expect(out.kinds.filter((k) => k === 'reasoning-end')).toHaveLength(1)
  })

  it('in the middle of the reply is picked up where it stopped, as one reply', async () => {
    const s = serverOf([
      drops([says('The answer'), says(' is')]),
      sends(thinks('hm'), says('is forty-two.'), delta({}, 'stop')),
    ])
    const out = await settled(read(patient(s.model)))
    expect(out).toMatchObject({
      text: 'The answer is forty-two.',
      finishReason: 'stop',
      error: undefined,
    })
    expect(said(s.sent[1])).toEqual([
      'user: go',
      'assistant: The answer ',
      `user: ${continuePrompt('The answer')}`,
    ])
    // One text part: a code block cut in half must not become two.
    expect(out.kinds.filter((k) => k === 'text-start')).toHaveLength(1)
    expect(out.kinds).not.toContain('reasoning-start')
  })

  it('once the reply is over leaves it as it is', async () => {
    const said = serverOf([drops([says('All of it.'), delta({}, 'stop'), used(4)]), answers('And more.')])
    const out = await settled(read(patient(said.model)))
    expect(out).toMatchObject({ text: 'All of it.', finishReason: 'stop', error: undefined })
    expect(said.sent).toHaveLength(1)

    const called = serverOf([
      drops([calls('call_1', 'write', '{"path":"a"}'), delta({}, 'tool_calls')]),
      answers('And more.'),
    ])
    const tools = await settled(read(patient(called.model)))
    expect(tools.toolCalls).toEqual([{ id: 'call_1', input: { path: 'a' } }])
    expect(tools).toMatchObject({ finishReason: 'tool-calls', error: undefined })
    expect(called.sent).toHaveLength(1)
  })

  // Claude's client says so before the connection is closed.
  it('once the model has said the reply is over leaves it as it is, too', async () => {
    const parts = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: '0' },
      { type: 'text-delta', id: '0', delta: 'All of it.' },
      { type: 'text-end', id: '0' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: { inputTokens: {}, outputTokens: {} } },
    ]
    const doStream = vi.fn(async () => {
      const left = [...parts]
      return {
        stream: new ReadableStream({
          pull: (c) => (left.length ? c.enqueue(left.shift()) : c.error(new Error('error decoding response body'))),
        }),
      }
    })
    const model = { specificationVersion: 'v3', provider: 'p', modelId: 'm', supportedUrls: {}, doStream }
    const out = await settled(read(patient(model as never)))
    expect(out).toMatchObject({ text: 'All of it.', finishReason: 'stop', error: undefined })
    expect(doStream).toHaveBeenCalledTimes(1)
  })

  // Claude counts the parts of each reply from nought: what one calls "0" can be
  // "1" in the next.
  it('twice, once in its text and once in a call after it, still shows every word', async () => {
    const text = (id: string, words: string) => [
      { type: 'text-start', id },
      { type: 'text-delta', id, delta: words },
    ]
    const ends = { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage: { inputTokens: {}, outputTokens: {} } }
    const replies = [
      [{ type: 'reasoning-start', id: '0' }, { type: 'reasoning-end', id: '0' }, ...text('1', 'One two, ')],
      [...text('0', 'three four. '), { type: 'text-end', id: '0' }, { type: 'tool-input-start', id: 'c', toolName: 'write' }],
      [...text('0', 'three four. Five six.'), { type: 'text-end', id: '0' }, ends],
    ]
    const doStream = vi.fn(async () => {
      const left = [...(replies.shift() ?? [])] as { type: string }[]
      const whole = left.at(-1)?.type === 'finish'
      return {
        stream: new ReadableStream({
          pull(c) {
            if (left.length) c.enqueue(left.shift())
            else if (whole) c.close()
            else c.error(new Error('error decoding response body'))
          },
        }),
      }
    })
    const model = { specificationVersion: 'v3', provider: 'p', modelId: 'm', supportedUrls: {}, doStream }
    const out = await settled(read(patient(model as never)))
    expect(out).toMatchObject({ text: 'One two, three four. Five six.', finishReason: 'stop', error: undefined })
  })

  it('again and again still loses nothing already written', async () => {
    const s = serverOf([
      drops([says('one,')]),
      drops([says('two,')]),
      sends(says('three'), delta({}, 'stop')),
    ])
    expect((await settled(read(patient(s.model)))).text).toBe('one, two, three')
    expect(said(s.sent[2])[1]).toBe('assistant: one, two,')
  })

  it('leaves no half word or begun line behind that the rest does not finish', async () => {
    for (const [cut, rest, whole] of [
      ['ships through |treach|er', 'dark waters.', 'ships through dark waters.'],
      ['It is| **|impor', '**vital** to know.', 'It is **vital** to know.'],
      ['It |is **|impor', ' vital to know.', 'It is vital to know.'],
      ['see |(|Fig', '(page 2)', 'see (page 2)'],
      ['call |foo(|ba', 'x) again', 'call foo(x) again'],
      ['a |multi|-|ele', 'part lens', 'a multi-part lens'],
      ['Capitals:|\n|4|.| **|R', '4. **London**', 'Capitals:\n4. **London**'],
      ['if (a) {|\n|    |ret', '\n    b()', 'if (a) {\n    b()'],
      ['It all changed |with the |r', 'the start of steam', 'It all changed with the start of steam'],
      // Not one word was whole: the question is asked again.
      ['Ligh', 'A lighthouse', 'A lighthouse'],
    ]) {
      const s = serverOf([
        drops(cut.split('|').map((piece) => says(piece))),
        sends(says(rest), delta({}, 'stop')),
      ])
      expect((await settled(read(patient(s.model)))).text).toBe(whole)
    }
  })

  it('inside a word leaves that word whole', async () => {
    for (const [resume, again] of [
      ['user-turn', ['treacher', 'ous waters.']],
      ['prefill', ['ous', ' waters.']],
    ] as const) {
      const s = serverOf([
        drops([says('ships through'), says(' treacher')]),
        sends(...again.map((words) => says(words)), delta({}, 'stop')),
      ])
      const out = await settled(read(patient(s.model, { resume })))
      expect(out.text, resume).toBe('ships through treacherous waters.')
    }
  })

  it('is not shown twice what a model that starts over repeats', async () => {
    const half = 'The lamp was lit at dusk by the keeper, who'
    const again = sends(
      says('The lamp was lit at'),
      says(' dusk by the keeper, who slept'),
      says(' all day.'),
      delta({}, 'stop')
    )
    // Asked in words it may start over; an engine may hand the prefill back.
    for (const resume of ['user-turn', 'prefill'] as const) {
      const s = serverOf([drops([says(half)]), again])
      const out = await settled(read(patient(s.model, { resume })))
      expect(out.text, resume).toBe(`${half} slept all day.`)
      expect(out.kinds.filter((k) => k === 'text-start')).toHaveLength(1)
    }
  })

  it('leaves no trace of a repeat that was itself cut off', async () => {
    const half = 'The lamp was lit at dusk by the keeper, who'
    // The connection breaks, or the reply just stops short.
    for (const cut of [drops([says('The lamp')]), sends(says('The lamp'))]) {
      const s = serverOf([
        answers('up'),
        drops([says(half)]),
        cut,
        sends(says('who slept all day.'), delta({}, 'stop')),
      ])
      const model = patient(s.model)
      await settled(read(model))
      expect((await settled(read(model))).text).toBe(`${half} slept all day.`)
      expect(said(s.sent[3])[1]).toBe(`assistant: ${half.replace('who', '')}`)
    }
    // Nor when that was the last try.
    const s = serverOf([drops([says(half)]), drops([says('The lamp')])])
    expect((await settled(read(patient(s.model)))).text).toBe(half.replace('who', ''))
  })

  it('gives out what was held back before anything that follows it', async () => {
    // Said before, so it could have been the start of a repeat.
    const s = serverOf([
      drops([says('It is done? It is')]),
      sends(says('is done'), calls('call_1', 'write', '{"path":"a"}'), delta({}, 'tool_calls')),
    ])
    const out = await settled(read(patient(s.model)))
    expect(out.text).toBe('It is done? It is done')
    expect(out.kinds.lastIndexOf('text-delta')).toBeLessThan(out.kinds.indexOf('tool-input-start'))
    expect(out.toolCalls).toHaveLength(1)
  })

  it('is not chased for ever, and what was written stays', async () => {
    const s = serverOf([drops([says('half')])])
    const out = await settled(read(patient(s.model)))
    expect(s.sent.length).toBeLessThanOrEqual(4)
    expect(failureFacts(out.error).message).toContain('error decoding response body')
    // Reported in the stream, which then ends as every reply does: one that
    // throws instead takes the text down with it.
    expect(out.text).toBe('half')
    expect(out.kinds.slice(-2)).toEqual(['finish-step', 'finish'])
  })

  it('is not picked up for a reader who has walked away', async () => {
    const s = serverOf([drops([thinks('hm')]), slowly(60_000, answers('late'))])
    const { stream } = await (patient(s.model) as LanguageModelV3).doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    })
    const reader = stream.getReader()
    const reading = (async () => {
      while (!(await reader.read()).done);
    })()
    await vi.advanceTimersByTimeAsync(5000)
    expect(s.sent).toHaveLength(2)
    expect(s.sent[1].signal?.aborted).toBe(false)
    await reader.cancel()
    await reading
    expect(s.sent[1].signal?.aborted).toBe(true)
  })

  it('in a reply that was itself being continued adds to the same message', async () => {
    const s = serverOf([drops([says(' two')]), sends(says(' three'), delta({}, 'stop'))])
    const model = patient(s.model, { resume: 'prefill' })
    const result = streamText({
      model,
      messages: [
        { role: 'user', content: 'count' },
        { role: 'assistant', content: 'one' },
      ],
      maxRetries: 0,
    })
    expect(await settled(Promise.resolve(result.text))).toBe(' two three')
    expect(said(s.sent[1])).toEqual(['user: count', 'assistant: one two'])
  })

  it('in such a reply is not shown the whole of it again either', async () => {
    const begun = 'The lamp was lit at dusk'
    const s = serverOf([
      drops([says(' by the keeper,')]),
      sends(says(`${begun} by the keeper, who slept.`), delta({}, 'stop')),
    ])
    const result = streamText({
      model: patient(s.model, { resume: 'prefill' }),
      messages: [
        { role: 'user', content: 'go on' },
        { role: 'assistant', content: begun },
      ],
      maxRetries: 0,
    })
    expect(await settled(Promise.resolve(result.text))).toBe(' by the keeper, who slept.')
  })

  it('goes back to asking in words when the server will not take a prefill', async () => {
    const s = serverOf([
      drops([says('Half of')]),
      httpError(400, 'Assistant response prefill is incompatible with enable_thinking.'),
      sends(says('of it'), delta({}, 'stop')),
    ])
    const out = await settled(read(patient(s.model, { resume: 'prefill' })))
    expect(out.text).toBe('Half of it')
    expect(said(s.sent[1]).at(-1)).toBe('assistant: Half of')
    expect(said(s.sent[2]).at(-1)).toBe(`user: ${continuePrompt('Half')}`)
  })

  it('halfway through a tool call names the call that will never finish', async () => {
    const s = serverOf([
      drops([calls('call_1', 'write', '{"path":"a')]),
      sends(calls('call_2', 'write', '{"path":"a.txt"}'), delta({}, 'tool_calls')),
    ])
    const abandoned: string[] = []
    const out = await settled(
      read(listening(patient(s.model), { onAbandoned: (id) => abandoned.push(id) }))
    )
    expect(out.toolCalls).toEqual([{ id: 'call_2', input: { path: 'a.txt' } }])
    expect(abandoned).toEqual(['call_1'])
  })

  it('after a whole tool call lets it run: the model will go on from its result', async () => {
    const s = serverOf([
      drops([
        says('Writing.'),
        calls('call_1', 'write', '{"path":"a.txt"}'),
        calls('call_2', 'write', '{"path":"b', 1),
      ]),
    ])
    const abandoned: string[] = []
    const out = await settled(
      read(listening(patient(s.model), { onAbandoned: (id) => abandoned.push(id) }))
    )
    expect(out).toMatchObject({
      text: 'Writing.',
      toolCalls: [{ id: 'call_1', input: { path: 'a.txt' } }],
      finishReason: 'tool-calls',
      error: undefined,
    })
    expect(abandoned).toEqual(['call_2'])
    expect(s.sent).toHaveLength(1)
  })
})

describe('a tool the provider runs itself', () => {
  it('is never run twice: a drop after it is reported', async () => {
    let asked = 0
    const agent = {
      specificationVersion: 'v3',
      provider: 'agent',
      modelId: 'agent',
      supportedUrls: {},
      doGenerate: () => Promise.reject(new Error('unused')),
      doStream: async () => {
        asked++
        const parts = [
          { type: 'stream-start', warnings: [] },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'edit',
            input: '{}',
            providerExecuted: true,
            dynamic: true,
          },
        ]
        return {
          stream: new ReadableStream({
            async pull(c) {
              await new Promise((r) => setTimeout(r, 10))
              const part = parts.shift()
              if (part) c.enqueue(part)
              else c.error(new Error('connection reset by peer'))
            },
          }),
        }
      },
    } as unknown as LanguageModel
    const out = await settled(read(patient(agent)))
    expect(asked).toBe(1)
    expect(failureFacts(out.error).message).toBe('connection reset by peer')
  })
})

describe('a stream that ends or goes wrong without the connection dropping', () => {
  it('is sent again when the server reports an outage inside it', async () => {
    const s = serverOf([sends({ error: { message: 'Overloaded' } }), answers('ok')])
    expect((await settled(read(patient(s.model)))).text).toBe('ok')
  })

  it('is sent again when it closes before saying anything', async () => {
    const s = serverOf([sends(thinks('hm')), answers('ok')])
    expect((await settled(read(patient(s.model)))).text).toBe('ok')
  })

  it('is picked up part-way only from a server known to say when it is done', async () => {
    const silent = serverOf([sends(says('All of it.'))])
    // Perhaps it never says so: asking a finished reply to go on spoils it.
    expect((await settled(read(patient(silent.model, { server: 'a' })))).text).toBe('All of it.')
    expect(silent.sent).toHaveLength(1)

    const usual = serverOf([answers('First.'), sends(says('Half of')), answers('of it')])
    const model = patient(usual.model, { server: 'b' })
    await settled(read(model))
    expect((await settled(read(model))).text).toBe('Half of it')
  })

  it('is not failed by one event nobody can read', async () => {
    const s = serverOf([
      sends(says('Hello'), { ping: true }, says(' there'), delta({}, 'stop')),
    ])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'Hello there',
      finishReason: 'stop',
      error: undefined,
    })
    expect(s.sent).toHaveLength(1)
  })

  it('does fail when that event is all there is', async () => {
    const s = serverOf([sends({ detail: 'model not deployed' })])
    const out = await settled(read(patient(s.model)))
    expect(String(out.error)).toContain('model not deployed')
  })
})

describe('a reply that ends at a length nobody asked for', () => {
  const cut = (wrote: number, read: number | undefined, ...events: unknown[]) =>
    sends(...events, delta({}, 'length'), used(wrote, read))

  it('goes on where it stopped, with room for the rest', async () => {
    const s = serverOf([brief([says('one two ')], answers('three four'))])
    const got = await settled(read(patient(s.model)))
    expect(got).toMatchObject({ text: 'one two three four', finishReason: 'stop' })
    expect(got.kinds.filter((k) => k === 'text-start')).toHaveLength(1)
    expect(said(s.sent[1]).slice(1)).toEqual([
      'assistant: one two ',
      `user: ${continuePrompt('one two')}`,
    ])
    expect(s.sent.map((r) => r.limit)).toEqual([undefined, 32_000])
    // The next one is given the room from the start.
    await settled(read(patient(s.model)))
    expect(s.sent.map((r) => r.limit)).toEqual([undefined, 32_000, 32_000])
  })

  it('goes on in pieces where the server never writes more at once', async () => {
    const most =
      (text: string): Reply =>
      (sent) =>
        cut(sent.limit === undefined ? 1024 : 4096, 10, says(text))(sent)
    const s = serverOf([most('one '), most('two '), most('three '), answers('four')])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'one two three four',
      finishReason: 'stop',
    })
  })

  it('does not go on for ever', async () => {
    const s = serverOf(repeat(50, cut(4096, 10, says('and on and '))))
    const got = await settled(read(patient(s.model)))
    expect(got.finishReason).toBe('length')
    expect(got.error).toBeUndefined()
    expect(s.sent).toHaveLength(8)
  })

  it('is written again when all of it was thinking', async () => {
    const s = serverOf([brief([thinks('hm')], sends(thinks('ah'), says('done'), delta({}, 'stop')))])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'done',
      finishReason: 'stop',
    })
    expect(said(s.sent[1])).toEqual(said(s.sent[0]))
  })

  it('is not written again when there is no more room to be had', async () => {
    const s = serverOf(repeat(9, cut(4096, 10, thinks('hm'))))
    expect(await settled(read(patient(s.model)))).toMatchObject({ finishReason: 'length' })
    expect(s.sent).toHaveLength(2)
  })

  it('is written again when it ended inside a tool call, which is not run', async () => {
    const abandoned: string[] = []
    const s = serverOf([
      brief(
        [calls('c1', 'write', '{"path":"/a","tex')],
        sends(calls('c2', 'write', '{"path":"/a"}'), delta({}, 'tool_calls'))
      ),
    ])
    const model = listening(patient(s.model), { onAbandoned: (id) => abandoned.push(id) })
    expect(await settled(read(model))).toMatchObject({
      toolCalls: [{ id: 'c2', input: { path: '/a' } }],
      finishReason: 'tool-calls',
    })
    expect(abandoned).toEqual(['c1'])
  })

  it('leaves a call alone that is badly spelt, not cut off', async () => {
    const s = serverOf([
      sends(calls('c1', 'write', '{"path":"C:\\Users\\me"}'), delta({}, 'tool_calls')),
      sends(calls('c2', 'write', '["/a"]'), delta({}, 'tool_calls')),
    ])
    expect((await settled(read(patient(s.model)))).toolCalls.map((c) => c.id)).toEqual(['c1'])
    expect((await settled(read(patient(s.model)))).toolCalls.map((c) => c.id)).toEqual(['c2'])
    expect(s.sent).toHaveLength(2)
  })

  it('ends with the tool calls that are whole: the model goes on from their results', async () => {
    const s = serverOf([
      brief(
        [
          calls('c1', 'write', '{"path":"/a"}'),
          calls('c2', 'write', '{"path":"/b","tex', 1),
        ],
        answers('unused')
      ),
    ])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      toolCalls: [{ id: 'c1', input: { path: '/a' } }],
      finishReason: 'tool-calls',
    })
    expect(s.sent).toHaveLength(1)
  })

  it('stays as it is when the window is full', async () => {
    const s = serverOf([cut(1024, 7168, says('one two')), answers('three')])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'one two',
      finishReason: 'length',
    })
    expect(s.sent).toHaveLength(1)
  })

  it('stays as it is when the length was asked for, or is no limit of the kind', async () => {
    const asked = serverOf([cut(1024, 10, says('one two')), answers('three')])
    const result = streamText({
      model: patient(asked.model),
      prompt: 'go',
      maxOutputTokens: 1024,
      maxRetries: 0,
    })
    expect(await settled(Promise.resolve(result.text))).toBe('one two')
    expect(asked.sent).toHaveLength(1)

    const odd = serverOf([cut(1037, 10, says('one two')), answers('three')])
    expect((await settled(read(patient(odd.model)))).text).toBe('one two')
    const engine = serverOf([cut(1024, 10, says('one two')), answers('three')])
    expect((await settled(read(patient(engine.model, { engine: true })))).text).toBe('one two')
  })

  it.each([
    [400, "This model's maximum context length is 16384 tokens. However, you requested 32010 tokens (10 in the messages, 32000 in the completion).", 8_000],
    [402, 'This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 900.', undefined],
    [413, 'Request too large for model `m` on tokens per minute (TPM): Limit 8000, Requested 32010', 8_000],
  ])('goes on with less room where that much is refused (%s)', async (status, refusal, less) => {
    const s = serverOf([
      cut(1024, 10, says('one two ')),
      httpError(status, refusal),
      answers('three'),
    ])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'one two three',
      finishReason: 'stop',
      error: undefined,
    })
    expect(s.sent.map((r) => r.limit)).toEqual([undefined, 32_000, less])
  })

  it('goes on without any where none is to be had, and asks for less from then on', async () => {
    const full = httpError(
      400,
      "This model's maximum context length is 8192 tokens. However, you requested more."
    )
    const s = serverOf([cut(1024, 10, says('one two ')), full, full, answers('three'), full, answers('four')])
    expect((await settled(read(patient(s.model)))).text).toBe('one two three')
    expect((await settled(read(patient(s.model)))).text).toBe('four')
    expect(s.sent.map((r) => r.limit)).toEqual([undefined, 32_000, 8_000, undefined, 8_000, undefined])
  })

  // Claude's API, asked for as much as it gives, once ended a reply there.
  it('does not hold later replies to less than the server gives by itself', async () => {
    const long = serverOf([cut(100_000, 10, says('one two')), answers('ok')])
    await settled(read(patient(long.model)))
    expect((await settled(read(patient(long.model)))).text).toBe('ok')
    expect(long.sent.map((r) => r.limit)).toEqual([undefined, undefined])

    forgetServers()
    const full = httpError(400, 'max_tokens is more than this window has left')
    const itself = (text: string) => cut(10_000, 10, says(text))
    const small = serverOf([itself('one '), full, itself('two '), answers('three'), answers('ok')])
    expect((await settled(read(patient(small.model)))).text).toBe('one two three')
    await settled(read(patient(small.model)))
    expect(small.sent.map((r) => r.limit)).toEqual([undefined, 32_000, undefined, undefined, undefined])
  })

  it('stays what it is when the rest cannot be had', async () => {
    const s = serverOf([cut(1024, 10, says('one two ')), ...repeat(9, httpError(400, 'no'))])
    expect(await settled(read(patient(s.model)))).toMatchObject({
      text: 'one two ',
      finishReason: 'length',
      error: undefined,
    })
  })
})

describe('a limit that is for what is said', () => {
  const ask = async (
    model: LanguageModel,
    room: PatienceHooks['roomToThink'] = { upTo: 8_000 },
    limit = 1_000
  ) => {
    const result = streamText({
      model: listening(patient(model), { roomToThink: room }),
      prompt: 'go',
      maxOutputTokens: limit,
      maxRetries: 0,
      onError: () => {},
    })
    const [text, finishReason] = await settled(
      Promise.all([result.text, result.finishReason]).catch(() => [])
    )
    return { text, finishReason }
  }
  const limits = (s: { sent: { limit?: number }[] }) => s.sent.map((r) => r.limit)
  const whole = { text: 'All of it.', finishReason: 'stop' }

  it('gives a model that thinks as much as it wants to say, from the start once that is known', async () => {
    const s = serverOf([ponders(1_500, 'All of it.')])
    expect(await ask(s.model)).toEqual(whole)
    expect(await ask(s.model)).toEqual(whole)
    expect(limits(s)).toEqual([1_000, 9_000, 9_000])
    // Not told that its reply was empty: it was cut off.
    expect(said(s.sent[1])).toEqual(said(s.sent[0]))
  })

  it('goes on with what thinking cut short', async () => {
    const s = serverOf([
      sends(thinks('hm'), says('one two '), delta({}, 'length')),
      answers('three four'),
    ])
    expect(await ask(s.model)).toEqual({ text: 'one two three four', finishReason: 'stop' })
    expect(said(s.sent[1]).at(-1)).toBe(`user: ${continuePrompt('one two')}`)
    expect(limits(s)).toEqual([1_000, 9_000])
  })

  it('knows of thinking that is only counted, not shown', async () => {
    const hidden = {
      ...used(1_000),
      usage: { ...used(1_000).usage, completion_tokens_details: { reasoning_tokens: 1_000 } },
    }
    const s = serverOf([sends(delta({}, 'length'), hidden), answers('All of it.')])
    expect(await ask(s.model)).toEqual(whole)
    expect(limits(s)).toEqual([1_000, 9_000])
  })

  it.each([
    ['does not think', [says('字'.repeat(1_000))]],
    ['said that much', [thinks('hm'), says('word '.repeat(800))]],
  ])('holds a model to it that %s', async (_, events) => {
    const s = serverOf([sends(...events, delta({}, 'length')), answers('more')])
    expect((await ask(s.model)).finishReason).toBe('length')
    expect(limits(s)).toEqual([1_000])
  })

  it('makes room once for a reply', async () => {
    const s = serverOf([ponders(20_000, 'never said')])
    expect(await ask(s.model)).toEqual({ text: '', finishReason: 'length' })
    expect(limits(s)).toEqual([1_000, 9_000])
    // Given it from the start, there is none to add.
    await ask(s.model)
    expect(limits(s)).toEqual([1_000, 9_000, 9_000])
  })

  it('asks for no more than the window has left', async () => {
    const s = serverOf([ponders(1_500, 'All of it.')])
    expect(await ask(s.model, { upTo: 8_000, window: 4_096 })).toEqual(whole)
    const [, more] = limits(s)
    expect(more).toBeGreaterThan(3_000)
    expect(more).toBeLessThan(4_096 - 512)
    // Nothing worth asking for is left in this one.
    const small = serverOf([ponders(1_500, 'All of it.')])
    expect(await ask(small.model, { upTo: 8_000, window: 1_700 })).toMatchObject({ text: '' })
    expect(limits(small)).toEqual([1_000])
  })

  it.each([
    [400, 'max_tokens is too large: 9000. This model supports at most 4096 completion tokens'],
    [400, "This model's maximum context length is 4096 tokens. However, you requested 9010 tokens."],
    [413, 'Request too large for model `m` on tokens per minute (TPM): Limit 6000, Requested 9010'],
  ])('takes less where that much is refused, and remembers it (%s)', async (status, refusal) => {
    const takes = (most: number) =>
      serverOf([
        (sent) => (sent.limit! > most ? httpError(status, refusal) : ponders(1_500, 'All of it.'))(sent),
      ])
    const some = takes(4_000)
    for (let i = 0; i < 2; i++) expect(await ask(some.model)).toEqual(whole)
    expect(limits(some)).toEqual([1_000, 9_000, 5_000, 3_000, 3_000])

    forgetServers()
    const none = takes(1_000)
    for (let i = 0; i < 2; i++) expect((await ask(none.model)).finishReason).toBe('length')
    expect(limits(none)).toEqual([1_000, 9_000, 5_000, 3_000, 2_000, 1_500, 1_000, 1_000])
  })

  it('does not take a conversation that is too long for a refusal of that room', async () => {
    const full = httpError(400, 'prompt is too long: 9001 tokens > 8192 maximum')
    const s = serverOf([ponders(500, 'yes'), ...repeat(6, full), ponders(500, 'yes')])
    await ask(s.model)
    expect((await ask(s.model)).finishReason).toBeUndefined()
    await ask(s.model)
    expect(limits(s)).toEqual([1_000, 9_000, 5_000, 3_000, 2_000, 1_500, 1_000, 9_000])
  })

  it('does not count a picture by the length of its file', async () => {
    const s = serverOf([ponders(1_500, 'All of it.')])
    const image = 'iVBORw0KGgo'.padEnd(80_000, 'A')
    const result = streamText({
      model: listening(patient(s.model), { roomToThink: { upTo: 8_000, window: 16_384 } }),
      messages: [{ role: 'user', content: [{ type: 'image', image, mediaType: 'image/png' }] }],
      maxOutputTokens: 1_000,
    })
    expect(await settled(Promise.resolve(result.text))).toBe('All of it.')
    expect(limits(s)).toEqual([1_000, 9_000])
  })

  it('is the limit of everything where nobody said otherwise', async () => {
    const s = serverOf([ponders(1_500, 'All of it.')])
    const result = streamText({ model: patient(s.model), prompt: 'go', maxOutputTokens: 1_000 })
    expect(await settled(Promise.resolve(result.finishReason))).toBe('length')
    expect(limits(s)).toEqual([1_000])
  })
})

describe('a conversation that is longer than the window', () => {
  const refusal = httpError(
    400,
    "This model's maximum context length is 8192 tokens. However, your messages resulted in 14522 tokens."
  )
  const long = 'some words of a long talk '.repeat(2_300)
  const send = (model: LanguageModel, prompt: string, maxOutputTokens?: number) => {
    const roomToThink = { upTo: 8_000 }
    const result = streamText({
      model: listening(patient(model), maxOutputTokens ? { roomToThink } : {}),
      prompt,
      maxOutputTokens,
      maxRetries: 0,
      onError: () => {},
    })
    return settled(Promise.resolve(result.text).then(String, (e) => String(e)))
  }

  // It asked for less and less of a reply first, up to six times.
  it.each([
    ['thinks', 1_000, ponders(1_500, 'yes'), 9_000],
    ['ends a reply early', undefined, brief([says('y')], answers('es')), 32_000],
  ])('is refused once by a server whose model %s', async (_, limit, reply, room) => {
    const s = serverOf([reply, reply, refusal])
    await send(s.model, 'go', limit)
    const before = s.sent.length
    await send(s.model, long, limit)
    expect(s.sent.slice(before).map((r) => r.limit)).toEqual([room])
  })

  it('may still fit when it is longer only by our own count', async () => {
    const near = long.slice(0, Math.floor((long.length * 8_600) / estimateTokens(long)))
    const reply = ponders(1_500, 'yes')
    const s = serverOf([
      ...repeat(2, reply),
      (sent) => (sent.limit! > 3_000 ? refusal : reply)(sent),
    ])
    await send(s.model, 'go', 1_000)
    expect(await send(s.model, near, 1_000)).toBe('yes')
    expect(s.sent.slice(2).map((r) => r.limit)).toEqual([9_000, 5_000, 3_000])
  })
})

describe('a reply that ends where the window does', () => {
  /** What the server of a reply of `wrote` tokens to `read` is taken to have a window of. */
  const learned = async (wrote: number, read: number, limit?: number, thought = false) => {
    const told: number[] = []
    const s = serverOf([
      sends(thought ? thinks('hm') : says('one two'), delta({}, 'length'), used(wrote, read)),
      answers('three'),
    ])
    const result = streamText({
      model: listening(patient(s.model, { onFullWindow: (tokens) => told.push(tokens) }), {
        roomToThink: { upTo: 8_000 },
      }),
      prompt: 'go',
      maxOutputTokens: limit,
      maxRetries: 0,
    })
    await settled(Promise.resolve(result.text))
    return { told, asked: s.sent.length }
  }

  it.each([
    ['as a live server did', 323, 16_061, 8_192, 16_384],
    ['with no limit asked for', 323, 16_061, undefined, 16_384],
    ['one that keeps a token back', 323, 16_060, 8_192, 16_384],
    ['one that counts a token more', 323, 16_062, 8_192, 16_384],
    ['a window in thousands', 323, 31_677, 8_192, 32_000],
  ])('says what that window is: %s', async (_, wrote, read, limit, window) => {
    expect(await learned(wrote, read, limit)).toEqual({ told: [window], asked: 1 })
  })

  it('is not asked for again with more room to think in', async () => {
    expect(await learned(323, 16_061, 1_000, true)).toEqual({ told: [16_384], asked: 1 })
  })

  it.each([
    ['was as long as asked for', 323, 16_061, 323],
    ['was cut at a length of the server itself', 4_096, 12_288, 8_192],
    ['was cut at a length in hundreds', 500, 15_884, 8_192],
    ['ended anywhere', 323, 16_100, 8_192],
    ['ended near a round number', 323, 16_063, 8_192],
    ['is of a server that does not count', 0, 0, 8_192],
  ])('says nothing of a window where the reply %s', async (_, wrote, read, limit) => {
    expect((await learned(wrote, read, limit)).told).toEqual([])
  })

  // One reply in two hundred that ends early comes to a round number by chance,
  // and a model with a million tokens was planned for with 16,384 from then on.
  it.each([
    ['went past it', 40_000, []],
    ['filled it', 16_062, [16_384, 16_384]],
    ['did not come near it', 5_000, [16_384]],
  ])('believes it only of a model that %s before', async (_, read, expected) => {
    const told: number[] = []
    const ends = (reason: string, prompt: number) =>
      sends(says('one two'), delta({}, reason), used(323, prompt))
    const s = serverOf([ends(read === 16_062 ? 'length' : 'stop', read), ends('length', 16_061)])
    const model = patient(s.model, { onFullWindow: (tokens) => told.push(tokens) })
    for (let n = 0; n < 2; n++) {
      await settled(
        Promise.resolve(
          streamText({ model, prompt: 'go', maxRetries: 0, maxOutputTokens: 8_192 }).text
        )
      )
    }
    expect(told).toEqual(expected)
  })

  it('says so of one that comes in one piece too', async () => {
    const told: number[] = []
    const s = serverOf([completes('one two', 'length', undefined, used(323, 16_061))])
    await settled(
      generateText({
        model: patient(s.model, { onFullWindow: (tokens) => told.push(tokens) }),
        prompt: 'go',
        maxOutputTokens: 8_192,
      })
    )
    expect(told).toEqual([16_384])
  })

  it('says nothing of one in one piece that was done', async () => {
    const told: number[] = []
    const s = serverOf([completes('one two', 'stop', undefined, used(323, 16_061))])
    const model = patient(s.model, { onFullWindow: (tokens) => told.push(tokens) })
    await settled(generateText({ model, prompt: 'go' }))
    expect(told).toEqual([])
  })

  it.each([
    ['gateway', 16_384],
    // What Flint loaded itself is asked, not guessed at.
    ['llamacpp', undefined],
  ])('is held to from then on, at a server that is not Flint’s own: %s', async (provider, window) => {
    const at = { provider, base_url: 'http://127.0.0.1:8080/v1' }
    const s = serverOf([sends(says('one two'), delta({}, 'length'), used(323, 16_061))])
    const model = patientFor(s.model, at as unknown as ProviderObject)
    await settled(Promise.resolve(streamText({ model, prompt: 'go', maxRetries: 0 }).text))
    const binding = { provider, baseUrl: at.base_url, model: (s.model as LanguageModelV3).modelId }
    expect(serverReportedLimit(binding)?.contextTokens).toBe(window)
  })
})

// It thought for an hour and 43 minutes, until the page ran out of memory and
// took every other chat with it.
describe('a model that thinks in circles', () => {
  const stopped = expect.stringMatching(/^user: go\s.*round in circles.*briefly/s)

  it('is stopped, told so, and asked again', async () => {
    let wasStopped: boolean | undefined
    const s = serverOf([
      circles(),
      (sent) => {
        wasStopped = s.sent[0].signal?.aborted
        // What it said to itself before does not count against it now.
        const thought = Array.from({ length: 20 }, (_, i) => circlingThought(i)).join('')
        return sends(thinks(thought), says('uga'), delta({}, 'stop'))(sent)
      },
    ])
    const out = await settled(read(patient(s.model)))
    expect(out).toMatchObject({ text: 'uga', error: undefined, finishReason: 'stop' })
    // The server is well: there is nothing to wait for.
    expect(out.tookMs).toBeLessThan(200)
    // First the old one: a server that does one thing at a time would wait for it.
    expect(wasStopped).toBe(true)
    expect(s.sent).toHaveLength(2)
    expect(said(s.sent[1])).toEqual([stopped])
  })

  it('is given up on when it does so again and again, in words of use to a person', async () => {
    const s = serverOf(repeat(9, circles()))
    const out = await settled(read(patient(s.model)))
    expect(s.sent).toHaveLength(3)
    expect(s.sent.every((sent) => sent.signal?.aborted)).toBe(true)
    expect(failureFacts(out.error)).toMatchObject({
      message: i18n.t('chat:transport.reasoningLoop'),
      retried: true,
    })
  })

  it('goes on from what it had said before', async () => {
    const s = serverOf([circles(says('I will look. ')), answers('It is uga.')])
    const out = await settled(read(patient(s.model)))
    expect(out).toMatchObject({ text: 'I will look. It is uga.', error: undefined })
    // What it thought does not go back to it.
    expect(JSON.stringify(s.sent[1].messages)).not.toContain('the line says uga')
  })

  it('is stopped where its answer goes round in circles, which nobody asks for twice', async () => {
    let told = 0
    const s = serverOf([
      ({ signal }) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (c) => signal?.addEventListener('abort', () => c.error(signal.reason), { once: true }),
            async pull(c) {
              await new Promise((read) => setTimeout(read, 1))
              const line = `data: ${JSON.stringify(says('and then the keeper lit the lamp again, '))}\n\n`
              told += 500
              if (!signal?.aborted) c.enqueue(new TextEncoder().encode(line.repeat(500)))
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        ),
    ])
    const out = await settled(read(patient(s.model)))
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0].signal?.aborted).toBe(true)
    expect(told).toBeLessThan(4_000)
    // What there is of it stays.
    expect(out.text).toMatch(/^and then the keeper lit the lamp again/)
    expect(failureFacts(out.error)).toMatchObject({
      message: i18n.t('chat:transport.replyLoop'),
      retried: true,
    })
  })

  it('has a call run that it made before', async () => {
    const s = serverOf([circles(calls('c1', 'write', '{"path":"a.txt"}'))])
    const out = await settled(read(patient(s.model)))
    expect(out).toMatchObject({ toolCalls: [{ input: { path: 'a.txt' } }], finishReason: 'tool-calls', error: undefined })
    expect(s.sent[0].signal?.aborted).toBe(true)
  })
})

describe("Flint's own engine", () => {
  const gone = unreachable(
    '127.0.0.1:8080 could not connect: tcp connect error: No connection could be made because the target machine actively refused it. (os error 10061)'
  )

  it('is loaded again once, and the request goes to the new one', async () => {
    const dead = serverOf([gone])
    const reloaded = serverOf([answers('back')])
    const revive = vi.fn(async () => reloaded.model)
    const out = await settled(
      read(patient(dead.model, { local: true, engine: true, revive }))
    )
    expect(out.text).toBe('back')
    expect(dead.sent).toHaveLength(1)
    expect(revive).toHaveBeenCalledTimes(1)
  })

  it('says why when it cannot be loaded again', async () => {
    const dead = serverOf([gone])
    const revive = vi.fn(async (): Promise<LanguageModel> => {
      throw new Error('not enough memory to load the model')
    })
    const out = await settled(
      read(patient(dead.model, { local: true, engine: true, revive }))
    )
    expect(failureFacts(out.error)).toMatchObject({
      message: 'not enough memory to load the model',
      retried: true,
    })
    expect(revive).toHaveBeenCalledTimes(1)
  })

  it('is not loaded over and over for a request that kills it', async () => {
    const dead = serverOf([gone])
    const revive = vi.fn(async () => dead.model)
    const out = await settled(
      read(patient(dead.model, { local: true, engine: true, revive }))
    )
    expect(out.error).toBeDefined()
    expect(revive).toHaveBeenCalledTimes(1)
  })

  it('writes a reply again that it could not read itself', async () => {
    const peg = httpError(
      500,
      'The model produced output that does not match the expected peg-native format'
    )
    const own = { local: true, engine: true, resume: 'prefill-flag' as const }
    const s = serverOf([peg, peg, answers('there')])
    expect(await settled(read(patient(s.model, own)))).toMatchObject({
      text: 'there',
      error: undefined,
    })
    expect(said(s.sent[0])).toEqual(['user: go'])
    expect(said(s.sent[2])).toEqual([
      expect.stringMatching(/^user: go.*does not match the expected peg-native format/s),
    ])

    const whole = serverOf([peg, completes('there')])
    const { text } = await settled(
      generateText({ model: patient(whole.model, own), prompt: 'go', maxRetries: 0 })
    )
    expect(text).toBe('there')
    expect(said(whole.sent[1])).toEqual([expect.stringMatching(/without calling a tool/)])
  })

  it('is told in words what was wrong after the text of such a reply', async () => {
    const s = serverOf([
      sends(says('I will look. '), {
        error: { code: 500, message: 'got exception: The model produced output that does not match the expected peg-native format' },
      }),
      answers('Done.'),
    ])
    const out = await settled(
      read(patient(s.model, { local: true, engine: true, resume: 'prefill-flag' }))
    )
    expect(out).toMatchObject({ text: 'I will look. Done.', error: undefined })
    // Going on from the prefill it would write the same call once more.
    const [last] = s.sent[1].messages.slice(-1)
    expect(last.role).toBe('user')
    expect(JSON.stringify(last.content)).toMatch(/I will look\..*could not be read/)
  })

  it('is reported at once where nothing can load it again', async () => {
    const dead = serverOf([gone])
    const out = await settled(read(patient(dead.model, { local: true, engine: true })))
    expect(out.error).toBeDefined()
    expect(dead.sent).toHaveLength(1)
    expect(out.tookMs).toBeLessThan(500)
  })
})
