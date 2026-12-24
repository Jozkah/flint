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
    expect(out[1]).toEqual(partial)
    expect(out[2]).toMatchObject({ role: 'user', content: [{ type: 'text' }] })
  })
  // Nothing tells half a word from a whole one, so the model says it again.
  it('goes on from the last word that is whole for certain', () => {
    const from = (content: unknown) => {
      const [, half, ask] = buildContinuationMessages<{ role: string; content: unknown }>(
        base,
        { role: 'assistant', content },
        'user-turn'
      )
      const { text } = (ask.content as { text: string }[])[0]
      return [half.content, text.split('\n\n')[1]]
    }
    expect(from('ships through treacher')).toEqual(['ships through ', 'ships through'])
    const thought = { type: 'reasoning', text: 'hm' }
    expect(from([thought, { type: 'text', text: 'in the 19' }])).toEqual([
      [thought, { type: 'text', text: 'in the ' }],
      'in the',
    ])
    expect(from('It costs 1,2')).toEqual(['It costs ', 'It costs'])
    // A line that has only just begun is begun again.
    expect(from('Steps:\n1. **')).toEqual(['Steps:\n', 'Steps:'])
    expect(from('Steps:\n- St')).toEqual(['Steps:\n', 'Steps:'])
    expect(from('Run it:\n```py')).toEqual(['Run it:\n', 'Run it:'])
    expect(from('It was lit.')).toEqual(['It was lit.', 'It was lit.'])
    expect(from('灯塔在十九世')).toEqual(['灯塔在十九世', '灯塔在十九世'])
    // A key or an address is no word to say again.
    const key = `the key ${'k3y'.repeat(20)}`
    expect(from(key)).toEqual([key, key])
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
    const long = `${'begin '.repeat(60)}and here it stopped.`
    const text = asked([{ type: 'reasoning', text: 'hm' }, { type: 'text', text: long }])
    expect(text).toContain('begin and here it stopped.\n\n')
    expect(text.length).toBeLessThan(long.length)
    // Asked to write "only" what comes next, a model ends its turn there. The
    // tool call it was about to make never comes, and the run is over half done.
    expect(text).not.toMatch(/\bonly\b/i)
    expect(text).toMatch(/then make the tool calls .+, if any\.$/)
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
  it('adds nothing after a mark that opens, or inside a word', () => {
    for (const before of ['see (', 'It is **', '**', 'called "', 'a multi-', 'and/', 'foo(', '[`']) {
      expect(continuationJoin(before, 'next'), before).toBe('')
    }
    for (const before of ['It is **bold**', 'called "it"', 'see (it)', 'a dash -', '`foo`']) {
      expect(continuationJoin(before, 'next'), before).toBe(' ')
    }
  })
  it('adds nothing in the middle of a name or a number', () => {
    const inside: [string, string][] = [
      ['The bug is in hv.', 'cpp, line 40.'],
      ['call `fs.', 'readFile`'],
      ['about 3.', '14 of them'],
      ['open src/index.', 'test.ts'],
    ]
    for (const [before, next] of inside) expect(continuationJoin(before, next), before).toBe('')
    // The end of a sentence, a number in a list, an abbreviation.
    const over: [string, string][] = [
      ['It is done.', 'The rest follows.'],
      ['It took until 2024.', 'Then it was over.'],
      ['Steps:\n1.', 'install it'],
      ['2.', 'run it'],
      ['a mark, e.g.', 'the first'],
      ['z.B.', 'das erste'],
      ['bolts, nuts etc.', 'are there'],
    ]
    for (const [before, next] of over) expect(continuationJoin(before, next), before).toBe(' ')
  })
  it('adds nothing in a script that is written without spaces', () => {
    expect(continuationJoin('灯塔在十九世', '纪很重要')).toBe('')
    expect(continuationJoin('the lamp', '，很亮')).toBe('')
    expect(continuationJoin('등대는', '밝다')).toBe(' ')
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
    // The word after it had begun, and was not shown.
    expect(shown('It all changed with the ', 'the rise of steam')).toBe('rise of steam')
    // A bracket that closes another one, a row of its own.
    expect(shown('if (a) {\n  b()\n}', '}')).toBe('}')
    expect(shown('| the | end |\n', '| the | next |')).toBe('| the | next |')
    // An engine that goes on by itself means what it says.
    expect(shown('oh no', ' no no', false)).toBe(' no no')
  })

  it('completes the word it was cut off in', () => {
    expect(shown('ships through treacher', 'treacherous waters')).toBe('ous waters')
    expect(shown('In the 19', '19th century')).toBe('th century')
    expect(shown('She did', "didn't know")).toBe("n't know")
    expect(shown('lit with a', 'an old lamp')).toBe('n old lamp')
    expect(shown('ships through rough', 'rough waters')).toBe(' waters')
    expect(shown('ships through rough', 'rough')).toBe('')
    expect(shown('It costs 1,2', '1,200 euros')).toBe('00 euros')
    // It finds its place by the words before that one.
    expect(shown('so that the light s', 'the light shines')).toBe('hines')
    expect(shown('so that the light s', 'the light reaches far')).toBe(' reaches far')
    // It chose another word after all.
    expect(shown('ships through rough', 'dark waters')).toBe(' dark waters')
    expect(shown('keep the light sh', 'keep the lighthouse')).toBe(' keep the lighthouse')
  })

  it('completes the line it was cut off at the start of', () => {
    expect(shown('Steps:\n1. **', '1. **Sort** it')).toBe('Sort** it')
    expect(shown('Steps:\n-', '- one cup')).toBe(' one cup')
    expect(shown('Steps:\n- ', '- one cup')).toBe('one cup')
    expect(shown('Steps:\n    cle', '    clear()')).toBe('ar()')
    expect(shown('| a | b |\n| **', '| **Noise** | low |')).toBe('Noise** | low |')
    // Another line after all.
    expect(shown('Capitals:\n4. **R', '4. **London**')).toBe('\n4. **London**')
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
      { text: 'faded as engineers', newTurn: true }
    )
    expect(await collect(out)).toBe('faded as engineers The bicycle is')
  })
  it('joins nothing for a prefill that continues mid-word', async () => {
    const out = prependContinuationToUIStream(source(['ing past']) as never, { text: 'engineer' })
    expect(await collect(out)).toBe('engineering past')
  })
  it('does not show twice what the model says again', async () => {
    const half = 'The lamp was lit at dusk by the keeper, who'
    for (const newTurn of [true, false]) {
      const out = prependContinuationToUIStream(
        source([half, ' slept', ' all day.']) as never,
        { text: half, newTurn }
      )
      expect(await collect(out)).toBe(`${half} slept all day.`)
    }
  })
  it('holds back nothing that was new', async () => {
    // Said before, so it could have been the start of a repeat.
    const out = prependContinuationToUIStream(source(['Yes']) as never, { text: 'Done? Yes. Sure?', newTurn: true })
    expect(await collect(out)).toBe('Done? Yes. Sure? Yes')
  })
})
