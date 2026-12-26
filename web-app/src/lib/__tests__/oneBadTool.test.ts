/**
 * A service that cannot read one tool refuses the whole request, whatever the
 * message was about. MCP servers name and describe their tools as they like,
 * so one of them was enough to stop every chat, run and room.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, tool } from 'ai'
import { Chat, cowork, net, offers, room, says as asks, selects, type Service } from '@/test/surfaces'
import {
  answers,
  calls,
  delta,
  httpError,
  refuses,
  scripted,
  sends,
  type Sent,
} from '@/test/scriptedServer'
import * as claude from '@/test/claudeServer'
import * as gemini from '@/test/geminiServer'
import * as responses from '@/test/responsesServer'
import { toast } from 'sonner'
import { normalizeToolInputSchema } from '@/lib/chat/transport/toolSchema'
import { MCP_FIND_TOOLS_NAME } from '@/lib/mcp-orchestrator/tool-budget'
import cases from '@/lib/chat/transport/toolSchema.fixtures.json'

const at = (provider: string, base_url: string, model: string, over = {}): Service => ({
  provider,
  base_url,
  model,
  over: {
    models: [{ id: model, capabilities: ['tools'], settings: undefined }],
    ...over,
  },
})
const hosted = at('my gateway', 'https://llm.example.com/v1', 'house-model')
const own = at('my-server', 'http://192.168.1.7:8000/v1', 'house-model')
const openai = at('openai', 'https://api.openai.com/v1', 'gpt-5')
const anthropic = at('anthropic', 'https://api.anthropic.com/v1', 'claude-sonnet-4-6')
const google = at('gemini', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-3.5-pro')

/** A tool that takes these arguments. */
const taking = (properties: Record<string, unknown>, required: string[] = []) =>
  tool({
    description: 'does something',
    inputSchema: jsonSchema({ type: 'object', properties, required } as never),
  }) as unknown as ReturnType<typeof offers>

const namesIn = ({ tools }: Sent) => tools.map((t) => t.function.name)
const argumentsOf = ({ function: { parameters } }: Sent['tools'][number]) =>
  (parameters as { properties: Record<string, object> }).properties

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(toast.warning).mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a schema that some service would refuse is put right', () => {
  it.each(cases)('$name', ({ schema, wanted }) => {
    const before = JSON.stringify(schema)
    const once = normalizeToolInputSchema(schema as Record<string, unknown>)
    expect(once).toEqual(wanted)
    expect(normalizeToolInputSchema(once)).toEqual(wanted)
    expect(JSON.stringify(schema)).toBe(before)
  })

  it('and one that leads round and round has an end', () => {
    const own = { type: 'object', properties: { a: { type: 'string' } } }
    const started = Date.now()
    const itself = Array.from({ length: 80 }, () => ({ $ref: '#' }))
    expect(normalizeToolInputSchema({ ...own, anyOf: itself })).toEqual(own)
    expect(Date.now() - started).toBeLessThan(1000)

    const chain = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, n) => [`p${n}`, { $ref: `#/properties/p${n + 1}` }])
    )
    const { properties } = normalizeToolInputSchema({ type: 'object', properties: chain })
    expect(Object.keys(properties as object)).toHaveLength(20_000)
    expect(properties).toMatchObject({ p0: { $ref: '#/$defs/properties_p1' } })
  })
})

describe('a tool whose name a service does not take', () => {
  const PLAIN = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/
  const LONG = `list_${'very_'.repeat(20)}long`
  const names = ['files.read', '21st_magic', 'notion/search page', '获取天气', LONG]
  const chatWithThem = () => {
    const chat = new Chat()
    chat.tools = Object.fromEntries(names.map((name) => [name, offers()]))
    return chat
  }
  const called = (chat: Chat) =>
    chat.messages.flatMap((m) => m.parts.map((p) => p.type).filter((t) => t.startsWith('tool-')))

  it('goes by another name there, and by its own here', async () => {
    selects(hosted)
    const server = scripted(
      [
        (sent) => sends(calls('c1', namesIn(sent)[0], '{"q":"a"}'), delta({}, 'tool_calls'))(sent),
        answers('one'),
        answers('two'),
      ],
      ({ tools, messages }) =>
        [...tools, ...messages.flatMap((m) => m.tool_calls ?? [])].every((t) =>
          PLAIN.test(t.function.name)
        )
          ? undefined
          : httpError(400, "Invalid 'tools[0].function.name': string does not match pattern.")
    )
    net.fetch = server.fetch
    const chat = chatWithThem()
    expect(await chat.say('read it')).toBe('one')
    expect(server.refused).toEqual([])
    expect(new Set(namesIn(server.sent[0])).size).toBe(names.length)
    expect(namesIn(server.sent[0])[0]).toBe('files_read')
    expect(called(chat)).toEqual(['tool-files.read'])
    // And is still called that in the history of the next message.
    expect(await chat.say('and now?')).toBe('two')
    expect(server.refused).toEqual([])
  })

  it('also with Claude, Gemini and OpenAI', async () => {
    const seen: string[] = []

    selects(anthropic)
    const claudes = claude.claudeServer([[claude.calls('c1', 'files_read', { q: 'a' })], [claude.says('one')]])
    net.fetch = claudes.fetch
    let chat = chatWithThem()
    expect(await chat.say('read it')).toBe('one')
    seen.push(...called(chat), ...claudes.sent.flatMap((s) => (s.tools ?? []).map((t) => String(t.name))))

    selects(google)
    const geminis = gemini.geminiServer([[gemini.calls('files_read')], [gemini.says('two')]])
    net.fetch = geminis.fetch
    chat = chatWithThem()
    expect(await chat.say('read it')).toBe('two')
    seen.push(...called(chat), ...geminis.sent.flatMap((s) => s.tools![0].functionDeclarations.map((t) => t.name)))

    selects(openai)
    const openais = responses.responsesServer([
      [responses.calls('c1', 'files_read')],
      [responses.says('three')],
    ])
    net.fetch = openais.fetch
    chat = chatWithThem()
    expect(await chat.say('read it')).toBe('three')
    seen.push(...called(chat), ...openais.sent.flatMap((s) => (s.tools ?? []).map((t) => t.name)))

    const [ran, sent] = [seen.filter((n) => n.startsWith('tool-')), seen.filter((n) => !n.startsWith('tool-'))]
    expect(ran).toEqual(['tool-files.read', 'tool-files.read', 'tool-files.read'])
    expect(sent.length).toBe(names.length * 6)
    expect(sent.filter((n) => !PLAIN.test(n))).toEqual([])
  })
})

describe('a tool that a service refuses all the same', () => {
  const broken = () => ({ aaa: offers(), broken: offers('broken'), look: offers() })
  const over =
    (refusal: (at: number, name: string) => string, status = 400) =>
    ({ tools }: Sent) => {
      const i = tools.findIndex((t) => t.function.name === 'broken')
      return i < 0 ? undefined : httpError(status, refusal(i, 'broken'))
    }

  it.each<[string, (at: number, name: string) => string]>([
    ['OpenAI', (_, name) => `Invalid schema for function '${name}': schema must have type 'object'.`],
    ['Groq', (at) => `'tools.${at}.function.parameters.type' : value must be one of "object"`],
    ['vLLM', (at) => `[{'type': 'value_error', 'loc': ('body', 'tools', ${at}, 'function', 'parameters'), 'msg': 'no'}]`],
    ['OpenRouter', (at) => `Provider returned error: tools[${at}].function.parameters is not valid under any of the given schemas`],
    ['Vertex', (_, name) => `Unable to submit request because \`${name}\` functionDeclaration \`parameters.data\` schema specified other fields alongside any_of.`],
  ])('is left out, and the others stay (%s)', async (_, refusal) => {
    selects(hosted)
    const server = scripted([answers('one'), answers('two')], over(refusal))
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    expect(await chat.say('hi')).toBe('one')
    expect(namesIn(server.sent.at(-1)!)).toEqual(['aaa', 'look'])
    // Not asked about again, and said to the user once.
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
    expect(vi.mocked(toast.warning).mock.calls.map(([said]) => said)).toEqual([
      expect.stringContaining('broken'),
    ])
  })

  it.each<[string, (at: number) => object]>([
    [
      'in another service’s JSON',
      () => ({
        error: {
          message: 'Provider returned error',
          code: 400,
          metadata: {
            provider_name: 'OpenAI',
            raw: JSON.stringify({ error: { message: "\nInvalid schema for function 'broken': no" } }),
          },
        },
      }),
    ],
    [
      'as a list of places',
      (at) => ({
        object: 'error',
        message: {
          detail: [
            {
              type: 'missing',
              loc: ['body', 'tools', at, 'function', 'parameters'],
              msg: 'Field required',
              input: { say: 'tools[0] is not it' },
            },
          ],
        },
      }),
    ],
  ])('whichever way it is told: %s', async (_, body) => {
    selects(hosted)
    const server = scripted([answers('one')], ({ tools }) => {
      const i = tools.findIndex((t) => t.function.name === 'broken')
      return i < 0 ? undefined : refuses(body(i))
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    expect(await chat.say('hi')).toBe('one')
    expect(namesIn(server.sent.at(-1)!)).toEqual(['aaa', 'look'])
  })

  it('by Claude', async () => {
    selects(anthropic)
    const server = claude.claudeServer([[claude.says('one')]], ({ tools }) => {
      const i = (tools ?? []).findIndex((t) => t.name === 'broken')
      return i < 0
        ? undefined
        : `tools.${i}.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    expect(await chat.say('hi')).toBe('one')
    expect(server.sent.at(-1)!.tools!.map((t) => t.name)).toEqual(['aaa', 'look'])
  })

  it('by Gemini', async () => {
    selects(google)
    const server = gemini.geminiServer([[gemini.says('one')]], ({ tools }) => {
      const i = (tools?.[0].functionDeclarations ?? []).findIndex((t) => t.name === 'broken')
      return i < 0
        ? undefined
        : `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.required[0]: property is not defined`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    expect(await chat.say('hi')).toBe('one')
    expect(server.sent.at(-1)!.tools![0].functionDeclarations.map((t) => t.name)).toEqual(['aaa', 'look'])
  })

  it('in Cowork and in a room', async () => {
    selects(hosted)
    let server = scripted([answers('Done.')], over((at) => `tools[${at}] is invalid`))
    net.fetch = server.fetch
    expect((await cowork([asks('go')], { tools: broken })).outcome).toMatchObject({ stoppedBy: 'done' })
    expect(server.refused).toHaveLength(1)

    selects(hosted)
    server = scripted([answers('one'), answers('two')], ({ tools }) =>
      tools.length ? httpError(400, `Invalid schema for function '${tools[0].function.name}': no`) : undefined
    )
    net.fetch = server.fetch
    expect(await room(hosted, 2)).toEqual([
      ['complete', 'one'],
      ['complete', 'two'],
    ])
  })

  it('by Gemini behind the OpenAI protocol, which counts them its own way', async () => {
    selects(hosted)
    const server = scripted(
      [answers('one')],
      over((i) => `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.properties[a].any_of[0]: no`)
    )
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    expect(await chat.say('hi')).toBe('one')
    expect(namesIn(server.sent.at(-1)!)).toEqual(['aaa', 'look'])
  })

  it('several of them are told of at once', async () => {
    selects(hosted)
    const server = scripted([answers('one')], ({ tools }) => {
      const i = tools.findIndex((t) => t.function.name.startsWith('bad'))
      return i < 0 ? undefined : httpError(400, `tools[${i}].function.parameters: no`)
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = { bad1: offers(), look: offers(), bad2: offers('2'), bad3: offers('3') }
    expect(await chat.say('hi')).toBe('one')
    expect(namesIn(server.sent.at(-1)!)).toEqual(['look'])
    expect(vi.mocked(toast.warning).mock.calls.map(([said]) => said)).toEqual([
      expect.stringMatching(/bad1, bad2, bad3/),
    ])
  })

  it('is offered again once its server describes it another way', async () => {
    selects(hosted)
    const server = scripted([answers('one')], ({ tools }) =>
      tools.some((t) => t.function.description === 'broken')
        ? httpError(400, "Invalid schema for function 'broken': no")
        : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = broken()
    await chat.say('hi')
    chat.tools = { ...broken(), broken: offers('mended') }
    await chat.say('more')
    expect(namesIn(server.sent.at(-1)!)).toEqual(['aaa', 'broken', 'look'])
  })

  it('says nothing about a tool that was only called', async () => {
    selects(hosted)
    const server = scripted([answers('one')], () =>
      httpError(400, "messages[2].tool_calls[0]: the call of 'look' has no result")
    )
    net.fetch = server.fetch
    const chat = new Chat()
    await chat.say('hi')
    expect(chat.error?.message).toContain('has no result')
    expect(server.sent).toHaveLength(1)
  })
})

describe('what one refusal says about every tool', () => {
  it('arguments with names Claude does not take: they go, and the tool only when it needs one', async () => {
    selects(anthropic)
    const KEYS = /^[a-zA-Z0-9_.-]{1,64}$/
    const server = claude.claudeServer([[claude.says('one')]], ({ tools }) => {
      const i = (tools ?? []).findIndex((t) =>
        Object.keys((t.input_schema as { properties: object }).properties).some((k) => !KEYS.test(k))
      )
      return i < 0
        ? undefined
        : `tools.${i}.custom.input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{1,64}$'`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    const odd = { type: 'string' }
    chat.tools = {
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`drive_${i}`, taking({ '$.xgafv': odd, id: odd }, ['id'])])
      ),
      needs: taking({ 'filter[name]': odd }, ['filter[name]']),
    }
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused.length).toBeLessThan(3)
    const sent = server.sent.at(-1)!.tools!
    expect(sent.map((t) => t.name)).not.toContain('needs')
    expect(sent).toHaveLength(30)
    expect(sent[0].input_schema).toMatchObject({ properties: { id: odd }, required: ['id'] })
  })

  it.each([
    ['with an escape in it', '^[\\w.-]{1,64}$', ['ok.1', 'id']],
    ['that is none', '^[a-z', []],
  ])('a rule for names %s', async (_, rule, stay) => {
    selects(anthropic)
    const server = claude.claudeServer([[claude.says('one')]], ({ tools }) => {
      const i = (tools ?? []).findIndex(
        (t) => '$x' in (t.input_schema as { properties: object }).properties
      )
      return i < 0
        ? undefined
        : `tools.${i}.custom.input_schema.properties: Property keys should match pattern '${rule}'`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    const any = { type: 'string' }
    chat.tools = { drive: taking({ $x: any, 'ok.1': any, id: any }), look: offers() }
    expect(await chat.say('hi')).toBe('one')
    const drive = server.sent.at(-1)!.tools!.find((t) => t.name === 'drive')
    const schema = drive?.input_schema as { properties: object } | undefined
    expect(Object.keys(schema?.properties ?? {})).toEqual(stay)
  })

  it('a description may only be so long', async () => {
    selects(hosted)
    const server = scripted([answers('one')], ({ tools }) => {
      const i = tools.findIndex((t) => (t.function.description ?? '').length > 1024)
      return i < 0
        ? undefined
        : httpError(
            400,
            `Invalid 'tools[${i}].function.description': string too long. Expected a string with maximum length 1024, but got a string with length ${tools[i].function.description!.length} instead.`
          )
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`t${i}`, offers(`Tool ${i}. ${'word '.repeat(400)}`)])
    )
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused).toHaveLength(1)
    expect(server.sent.at(-1)!.tools).toHaveLength(12)
    expect(server.sent.at(-1)!.tools[0].function.description).toMatch(/^Tool 0\. word .*word…$/)
  })

  const [URL, STATE] = [
    { type: 'string', format: 'uri' },
    { type: 'string', enum: ['', 'open', 'closed'] },
  ]
  const twelve = () =>
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`t${i}`, taking({ url: URL, state: STATE })]))

  it.each<[string, string, (json: string) => boolean, object]>([
    [
      'a format it does not know',
      "properties[url].format: only 'enum' and 'date-time' are supported for STRING type",
      (json) => json.includes('"format"'),
      { url: { type: 'string' }, state: STATE },
    ],
    [
      'an empty value',
      'properties[state].enum[0]: cannot be empty',
      (json) => json.includes('""'),
      { url: URL, state: { type: 'string', enum: ['open', 'closed'] } },
    ],
  ])('%s goes, and the tools stay (Gemini)', async (_, words, has, properties) => {
    selects(google)
    const server = gemini.geminiServer([[gemini.says('one')]], ({ tools }) => {
      const i = (tools?.[0].functionDeclarations ?? []).findIndex((t) => has(JSON.stringify(t.parameters)))
      return i < 0
        ? undefined
        : `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.${words}`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = twelve()
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused).toHaveLength(1)
    const sent = server.sent.at(-1)!.tools![0].functionDeclarations
    expect(sent).toHaveLength(12)
    expect(sent[0].parameters).toMatchObject({ properties })
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('a keyword a server has never heard of', async () => {
    selects(hosted)
    const server = scripted([answers('one')], ({ tools }) => {
      const i = tools.findIndex((t) => 'uniqueItems' in argumentsOf(t).ids)
      return i < 0
        ? undefined
        : httpError(
            400,
            `Invalid JSON payload received. Unknown name "uniqueItems" at 'tools[0].function_declarations[${i}].parameters.properties[0].value': Cannot find field.`
          )
    })
    net.fetch = server.fetch
    const chat = new Chat()
    const ids = { type: 'array', items: { type: 'string' }, uniqueItems: true }
    chat.tools = Object.fromEntries(
      // One argument is called like it, and stays.
      Array.from({ length: 12 }, (_, i) => [`t${i}`, taking({ ids, uniqueItems: { type: 'boolean' } })])
    )
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused).toHaveLength(1)
    const sent = server.sent.at(-1)!.tools
    expect(sent).toHaveLength(12)
    expect(argumentsOf(sent[0])).toEqual({
      ids: { type: 'array', items: { type: 'string' } },
      uniqueItems: { type: 'boolean' },
    })
  })

  // llama.cpp says where in the schema, and not in the schema of which tool.
  it.each([
    'JSON schema conversion failed:\nInvalid pattern ^[a-z$: unterminated character class',
    'Failed to initialize samplers: failed to parse grammar',
  ])('what it cannot make a grammar of: %s', async (refusal) => {
    selects({ ...own, model: refusal })
    const server = scripted([answers('one'), answers('two')], ({ tools }) =>
      JSON.stringify(tools).includes('"pattern"') ? httpError(400, refusal) : undefined
    )
    net.fetch = server.fetch
    const chat = new Chat()
    const name = { type: 'string', description: 'Lower case.', pattern: '^[a-z$' }
    chat.tools = { save: taking({ name }, ['name']), look: offers() }
    expect(await chat.say('hi')).toBe('one')
    expect(chat.error).toBeUndefined()
    const { tools } = server.sent.at(-1)!
    expect(tools).toHaveLength(2)
    expect(tools[0].function.parameters).toEqual({
      type: 'object',
      properties: { name: { type: 'string', description: 'Lower case.' } },
      required: ['name'],
    })
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
  })

  it('an argument must have a type', async () => {
    selects(google)
    const untyped = (schema: unknown): boolean =>
      !!schema &&
      typeof schema === 'object' &&
      Object.entries(schema).some(
        ([key, value]) =>
          (key === 'items' && !(value as { type?: string }).type) ||
          (key === 'properties' && Object.values(value as object).some((v) => !v.type || untyped(v))) ||
          untyped(value)
      )
    const server = gemini.geminiServer([[gemini.says('one')]], ({ tools }) => {
      const i = (tools?.[0].functionDeclarations ?? []).findIndex((t) => untyped(t.parameters))
      return i < 0
        ? undefined
        : `* GenerateContentRequest.tools[0].function_declarations[${i}].parameters.properties[rows].items: missing field.`
    })
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`t${i}`, taking({ rows: { type: 'array' }, any: {} })])
    )
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused).toHaveLength(1)
    expect(server.sent.at(-1)!.tools![0].functionDeclarations).toHaveLength(12)
  })
})

describe('a tool that Gemini’s own package cannot put into words', () => {
  it.each<[string, Record<string, unknown>]>([
    ['values of two types', { size: { enum: ['auto', 1] } }],
    ['a value the type does not have', { order: { type: 'string', enum: ['asc', null] } }],
    ['no values', { order: { type: 'string', enum: [] } }],
    ['a reference to an argument', { a: { type: 'string' }, b: { $ref: '#/properties/a' } }],
    ['a reference to nothing', { a: { $ref: '#/$defs/Gone' } }],
    ['a reference to itself', { and: { type: 'array', items: { $ref: '#' } } }],
  ])('%s', async (_, properties) => {
    selects(google)
    const server = gemini.geminiServer([[gemini.says('one')]])
    net.fetch = server.fetch
    const chat = new Chat()
    chat.tools = { odd: taking(properties), look: offers() }
    expect(await chat.say('hi')).toBe('one')
    expect(chat.error).toBeUndefined()
    expect(server.sent.at(-1)!.tools![0].functionDeclarations.map((t) => t.name)).toEqual(['odd', 'look'])
  })
})

describe('more tools than a service takes', () => {
  const many = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`mcp_${i}`, offers(`thing ${i}`)]))
  const chatWith = (n: number) => {
    const chat = new Chat()
    chat.tools = { ...many(n), web_search: offers() }
    chat.servers = Object.fromEntries(Object.keys(many(n)).map((name) => [name, 'big']))
    return chat
  }
  const tooMany =
    (most: number, refusal: (n: number) => string) =>
    ({ tools }: Sent) =>
      tools.length > most ? httpError(400, refusal(tools.length)) : undefined

  it('a hosted one is sent 128 at most, and the rest can be found', async () => {
    selects(hosted)
    const server = scripted(
      [answers('one')],
      tooMany(128, (n) => `Invalid 'tools': array too long. Expected an array with maximum length 128, but got an array with length ${n} instead.`)
    )
    net.fetch = server.fetch
    expect(await chatWith(200).say('hi')).toBe('one')
    expect(server.refused).toEqual([])
    const names = namesIn(server.sent[0])
    expect(names).toHaveLength(128)
    expect(names).toContain('web_search')
    expect(names).toContain(MCP_FIND_TOOLS_NAME)
  })

  it('Claude and a server of one’s own get them all', async () => {
    selects(anthropic)
    const claudes = claude.claudeServer([[claude.says('one')]])
    net.fetch = claudes.fetch
    expect(await chatWith(200).say('hi')).toBe('one')
    expect(claudes.sent[0].tools).toHaveLength(201)

    selects(own)
    const server = scripted([answers('two')])
    net.fetch = server.fetch
    expect(await chatWith(200).say('hi')).toBe('two')
    expect(server.sent[0].tools).toHaveLength(201)
  })

  it.each([
    ['says how many it takes', (n: number) => `Too many tools: ${n} provided, maximum is 64.`],
    ['says only that they are too many', () => 'tools: too many tools were given'],
  ])('a service that takes fewer and %s', async (_, refusal) => {
    selects(hosted)
    const server = scripted([answers('one'), answers('two')], tooMany(64, refusal))
    net.fetch = server.fetch
    const chat = chatWith(100)
    expect(await chat.say('hi')).toBe('one')
    expect(server.refused).toHaveLength(1)
    // From then on the rest is held back in the open.
    expect(await chat.say('more')).toBe('two')
    expect(server.refused).toHaveLength(1)
    expect(server.sent.at(-1)!.tools.length).toBeLessThanOrEqual(64)
    expect(namesIn(server.sent.at(-1)!)).toEqual(
      expect.arrayContaining(['web_search', MCP_FIND_TOOLS_NAME])
    )
  })
})
