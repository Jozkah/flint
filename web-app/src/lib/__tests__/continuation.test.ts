import { describe, it, expect, vi } from 'vitest'
import {
  buildContinuationMessages,
  continuationJoin,
  continuationStrategy,
  withContinueFinalMessage,
  withoutRepeats,
} from '../chat/transport/continuation'
import { prependContinuationToUIStream } from '../chat/transport/messageShaping'

const p = (provider: string, base_url?: string, api_type?: 'anthropic' | 'openai') =>
  ({ provider, base_url, api_type }) as Parameters<typeof continuationStrategy>[0]

describe('continuationStrategy', () => {
  it('keeps the engine prefill for MLX', () => {
    expect(continuationStrategy(p('mlx'))).toBe('prefill')
  })
  // llama.cpp goes on by itself too, but then says the whole prefill again
  // first. Told to continue it, it does not.
  it('tells llama.cpp to continue the final message', () => {
    expect(continuationStrategy(p('llamacpp'))).toBe('prefill-flag')
  })
  it('asks OpenAI-compatible servers to continue the final message', () => {
    expect(continuationStrategy(p('my-vllm', 'http://100.1.2.3:8553/v1'))).toBe('prefill-flag')
    expect(continuationStrategy(p('litellm', 'http://x/v1'))).toBe('prefill-flag')
    // An `openai` entry pointed at a gateway is the compatible route.
    expect(continuationStrategy(p('openai', 'https://ai.example.com/v1'))).toBe('prefill-flag')
  })
  it('uses a user turn where the provider cannot prefill', () => {
    expect(continuationStrategy(p('openai', 'https://api.openai.com/v1'))).toBe('user-turn')
    expect(continuationStrategy(p('openai'))).toBe('user-turn')
    expect(continuationStrategy(p('anthropic'))).toBe('user-turn')
    expect(continuationStrategy(p('gemini'))).toBe('user-turn')
    expect(continuationStrategy(p('my-proxy', 'http://x/v1', 'anthropic'))).toBe('user-turn')
  })
})

describe('buildContinuationMessages', () => {
  const base = [{ role: 'user', content: 'hi' }]
  const partial = { role: 'assistant', content: 'half' }
  it('ends on the partial reply for a prefill', () => {
    expect(buildContinuationMessages(base, partial, 'prefill')).toEqual([...base, partial])
    expect(buildContinuationMessages(base, partial, 'prefill-flag')).toEqual([...base, partial])
  })
  it('asks for the rest as a user turn otherwise', () => {
    const out = buildContinuationMessages(base, partial, 'user-turn')
    expect(out).toHaveLength(3)
    expect(out[1]).toBe(partial)
    expect(out[2]).toMatchObject({ role: 'user', content: [{ type: 'text' }] })
  })
  // A small model asked only to go on often starts over; one that is told
  // where it stopped rarely does.
  it('says where the reply stopped', () => {
    const asked = (content: unknown) => {
      const out = buildContinuationMessages<{ role: string; content: unknown }>(
        base,
        { role: 'assistant', content },
        'user-turn'
      )
      return (out[2].content as { text: string }[])[0].text
    }
    expect(asked('half')).toContain('\n\nhalf\n\n')
    const long = `${'begin '.repeat(60)}and here it stopped`
    const text = asked([{ type: 'reasoning', text: 'hm' }, { type: 'text', text: long }])
    expect(text).toContain('begin and here it stopped\n\n')
    expect(text.length).toBeLessThan(long.length)
  })
})

describe('continuationJoin', () => {
  it('adds a space between a cut-off word and a fresh start', () => {
    expect(continuationJoin('faded as engineers', 'The bicycle')).toBe(' ')
  })
  it('adds nothing when whitespace or closing punctuation is already there', () => {
    expect(continuationJoin('engineers ', 'The')).toBe('')
    expect(continuationJoin('engineers', ' the')).toBe('')
    expect(continuationJoin('engineers', '.')).toBe('')
    expect(continuationJoin('', 'x')).toBe('')
  })
})

describe('withoutRepeats', () => {
  /** What is shown of `next`, which has to be the same whatever pieces it comes in. */
  const shown = (before: string, next: string, newTurn = true) => {
    const ways = [[next], [...next], next.match(/\s*\S+|\s+$/g) ?? []].map((pieces) => {
      const rest = withoutRepeats(before, newTurn)
      return pieces.map((piece) => rest.take(piece)).join('') + rest.end()
    })
    expect(new Set(ways).size).toBe(1)
    return ways[0]
  }
  const LAMP =
    'In the 19th century, lighthouses kept ships away from rocky shores. These structures were'

  it('passes on what a reply goes on with', () => {
    expect(shown('faded as engineers', 'The bicycle is')).toBe(' The bicycle is')
    expect(shown('faded as engineers', ', who')).toBe(', who')
    expect(shown('faded as engineer', 'ing past', false)).toBe('ing past')
    expect(shown(LAMP, ' built high up', false)).toBe(' built high up')
  })

  it('leaves out a reply that is said again from the start', () => {
    for (const newTurn of [true, false]) {
      expect(shown(LAMP, `${LAMP} built high up`, newTurn)).toBe(' built high up')
      expect(shown(`\n\n${LAMP}`, `${LAMP} built`, newTurn)).toBe(' built')
    }
    // Cut off in the middle of a word.
    expect(shown('Lighthouses were essential for ma', 'Lighthouses were essential for maritime')).toBe('ritime')
  })

  it('leaves out the last words when they are said again', () => {
    expect(shown(LAMP, 'These structures were often high.')).toBe(' often high.')
    expect(shown(`${LAMP} essential for ma`, 'were essential for maritime use')).toBe('ritime use')
  })

  it('leaves out even one word when it is the very last, said again', () => {
    expect(shown('It all changed with the rise', 'the rise of steam')).toBe(' of steam')
    expect(shown('It all changed with the rise', 'rise of steam')).toBe(' of steam')
    expect(shown('return foo', 'foo(bar)')).toBe('(bar)')
    // A longer word, a bracket that closes another one, a row of its own.
    expect(shown('half the price per', 'person')).toBe(' person')
    expect(shown('if (a) {\n  b()\n}', '}')).toBe('}')
    expect(shown('| the | end |\n', '| the | next |')).toBe('| the | next |')
    // An engine that goes on by itself means what it says.
    expect(shown('oh no', ' no no', false)).toBe(' no no')
  })

  it('starts a new paragraph for a reply that starts over and takes another turn', () => {
    const next = 'In the 19th century, lighthouses were often built by hand.'
    expect(shown(LAMP, next)).toBe(`\n\n${next}`)
  })

  it('leaves out nothing that only looks like a repeat', () => {
    // An engine that goes on by itself, cut off inside a number.
    expect(shown('1', '10 euros', false)).toBe('10 euros')
    expect(shown(`1${'0'.repeat(20)}`, `${'0'.repeat(15)}1`, false)).toBe(`${'0'.repeat(15)}1`)
    // The next line begins as the first one did.
    const line = 'SELECT * FROM users WHERE id ='
    expect(shown(`${line} 1;\n`, `${line} 2;`, false)).toBe(`${line} 2;`)
    expect(shown(`${line} 1;\n`, `${line} 2;`)).toContain(`${line} 2;`)
  })

  it('does not take words in common for a repeat', () => {
    expect(shown('The lamp was lit at dusk. The', 'lamp was bright.')).toBe(' lamp was bright.')
    expect(shown('const a = 1\nconst b = 2\n', 'const c = 3')).toBe('const c = 3')
    expect(shown('Is it done? Yes', '.')).toBe('.')
    expect(shown('Is it done? Yes.', 'Yes')).toBe(' Yes')
  })

  it('adds nothing when nothing new is said', () => {
    expect(shown(LAMP, 'These structures were')).toBe('')
    expect(shown(LAMP, LAMP)).toBe('')
    expect(shown(LAMP, LAMP.slice(0, 40))).toBe('')
    expect(shown(LAMP, '')).toBe('')
  })
})

describe('withContinueFinalMessage', () => {
  const run = async (messages: unknown[]) => {
    const inner = vi.fn(async () => new Response('{}'))
    await withContinueFinalMessage(inner as never)('http://x/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages }),
    })
    const init = (inner.mock.calls[0] as unknown as [string, { body: string }])[1]
    return JSON.parse(init.body)
  }
  it('asks the server to continue a trailing assistant message', async () => {
    const body = await run([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'half' }])
    expect(body.continue_final_message).toBe(true)
    expect(body.add_generation_prompt).toBe(false)
    expect(body.model).toBe('m')
  })
  it('leaves an ordinary request alone', async () => {
    const body = await run([{ role: 'user', content: 'a' }])
    expect(body.continue_final_message).toBeUndefined()
    expect(body.add_generation_prompt).toBeUndefined()
  })
})

describe('prependContinuationToUIStream', () => {
  const source = (deltas: string[]) =>
    new ReadableStream({
      start(c) {
        c.enqueue({ type: 'text-start', id: 't' })
        for (const delta of deltas) c.enqueue({ type: 'text-delta', id: 't', delta })
        c.close()
      },
    })
  const collect = async (s: ReadableStream) => {
    const r = s.getReader()
    let text = ''
    for (;;) {
      const { done, value } = await r.read()
      if (done) return text
      if ((value as { type: string }).type === 'text-delta') text += (value as { delta: string }).delta
    }
  }
  it('spaces the pieces when the resume started a new turn', async () => {
    const out = prependContinuationToUIStream(
      source(['The bicycle', ' is']) as never,
      { text: 'faded as engineers' },
      { joinFirstDelta: true }
    )
    expect(await collect(out)).toBe('faded as engineers The bicycle is')
  })
  it('joins nothing for a prefill that continues mid-word', async () => {
    const out = prependContinuationToUIStream(source(['ing past']) as never, { text: 'engineer' })
    expect(await collect(out)).toBe('engineering past')
  })
  it('does not show twice what the model says again', async () => {
    const half = 'The lamp was lit at dusk by the keeper, who'
    for (const joinFirstDelta of [true, false]) {
      const out = prependContinuationToUIStream(
        source([half, ' slept', ' all day.']) as never,
        { text: half },
        { joinFirstDelta }
      )
      expect(await collect(out)).toBe(`${half} slept all day.`)
    }
  })
  it('holds back nothing that was new', async () => {
    // Said before, so it could have been the start of a repeat.
    const out = prependContinuationToUIStream(source(['Yes']) as never, { text: 'Done? Yes. Sure?' }, { joinFirstDelta: true })
    expect(await collect(out)).toBe('Done? Yes. Sure? Yes')
  })
})
