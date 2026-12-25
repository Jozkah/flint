import { describe, expect, it } from 'vitest'
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import { textToolCallMiddleware } from '@/lib/textToolCallMiddleware'
import cases from '@/lib/textToolCalls.fixtures.json'

const tools = [
  {
    type: 'function' as const,
    name: 'read_file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
]

const params = (withTools = true) =>
  ({ prompt: [], tools: withTools ? tools : undefined }) as unknown as LanguageModelV3CallOptions
/** The tool the shared cases call. */
const look = { ...tools[0], name: 'look', inputSchema: { type: 'object' as const, properties: {} } }

const stop = { unified: 'stop' as const, raw: 'stop' }
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function streamOf(deltas: string[], extra: LanguageModelV3StreamPart[] = []) {
  const parts: LanguageModelV3StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    ...deltas.map(
      (delta): LanguageModelV3StreamPart => ({ type: 'text-delta', id: 't', delta })
    ),
    { type: 'text-end', id: 't' },
    ...extra,
    { type: 'finish', usage, finishReason: stop } as LanguageModelV3StreamPart,
  ]
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

async function run(
  deltas: string[],
  opts: {
    withTools?: boolean
    extra?: LanguageModelV3StreamPart[]
    asks?: Partial<LanguageModelV3CallOptions>
  } = {}
) {
  const mw = textToolCallMiddleware()
  const result = await mw.wrapStream!({
    doGenerate: async () => {
      throw new Error('unused')
    },
    doStream: async () => ({ stream: streamOf(deltas, opts.extra) }),
    params: { ...params(opts.withTools ?? true), ...opts.asks },
    model: {} as never,
  })
  const parts: LanguageModelV3StreamPart[] = []
  const reader = result.stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

/** A reply in one piece, once the middleware has read it. */
const whole = (content: LanguageModelV3Content[], asks: Partial<LanguageModelV3CallOptions>) =>
  textToolCallMiddleware().wrapGenerate!({
    doGenerate: async () => ({ content, finishReason: stop, usage, warnings: [] }),
    doStream: async () => {
      throw new Error('unused')
    },
    params: { ...params(), ...asks },
    model: {} as never,
  })

const textOf = (parts: LanguageModelV3StreamPart[]) =>
  parts.map((p) => (p.type === 'text-delta' ? p.delta : '')).join('')

describe('textToolCallMiddleware stream', () => {
  it('converts a Hermes call split across deltas and flips the finish reason', async () => {
    const parts = await run([
      'Let me look. <tool',
      '_call>{"name":"read_file",',
      '"arguments":{"path":"a.txt"}}</tool_',
      'call>',
    ])
    expect(textOf(parts)).toBe('Let me look. ')
    const call = parts.find((p) => p.type === 'tool-call')
    expect(call).toMatchObject({ toolName: 'read_file', input: '{"path":"a.txt"}' })
    const finish = parts.find((p) => p.type === 'finish') as { finishReason: { unified: string } }
    expect(finish.finishReason.unified).toBe('tool-calls')
  })

  it('runs a gemma tool_code block, print() wrapped, as a real call (T7-070)', async () => {
    const parts = await run(['```tool', '_code\nprint(read_file(path="notes.md"))\n', '```'])
    expect(textOf(parts)).toBe('')
    expect(parts.find((p) => p.type === 'tool-call')).toMatchObject({
      toolName: 'read_file',
      input: '{"path":"notes.md"}',
    })
  })

  it('runs a gemma tool_code call with single quotes', async () => {
    const ok = await run(["```tool_code\nread_file(path='x.txt')\n```"])
    expect(ok.find((p) => p.type === 'tool-call')).toMatchObject({ input: '{"path":"x.txt"}' })
  })

  it('passes ordinary text, including a lone "<", through untouched', async () => {
    const parts = await run(['a < b and ', '<b>bold</b>'])
    expect(textOf(parts)).toBe('a < b and <b>bold</b>')
    expect(parts.some((p) => p.type === 'tool-call')).toBe(false)
  })

  const unknown = '<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>'

  it('hands on a call to an unknown tool, for the model to be told', async () => {
    const parts = await run(['Wait. ', unknown])
    expect(textOf(parts)).toBe('Wait. ')
    expect(parts.find((p) => p.type === 'tool-call')).toMatchObject({ toolName: 'rm_rf' })
  })

  it('leaves an answer that shows what such a call looks like as it is', async () => {
    for (const text of [`So:\n\`\`\`\n${unknown}\n\`\`\``, `${unknown} is how it is written.`]) {
      const parts = await run([text])
      expect(textOf(parts)).toBe(text)
      expect(parts.some((p) => p.type === 'tool-call')).toBe(false)
    }
  })

  const real = '<tool_call>{"name": "look", "arguments": {"q": "x"}}</tool_call>'
  const shown = real.replace('"x"', '"for show"')

  // A block that shows a call is closed after it. Where nothing follows the call,
  // the model forgot to close the one before.
  it.each([
    ['in a code block nobody closed', `So:\n\`\`\`js\nlook()\n\n${real}`, 'So:\n```js\nlook()\n\n'],
    [
      'after one that was shown in a code block',
      `So:\n\`\`\`\n${shown}\n\`\`\`\nNow:\n${real}`,
      `So:\n\`\`\`\n${shown}\n\`\`\`\nNow:\n`,
    ],
    ['after one that was shown in inline code', `Like \`${shown}\`. Now: ${real}`, `Like \`${shown}\`. Now: `],
  ])('makes a call %s', async (_, text, words) => {
    for (const pieces of [[...text], [text]]) {
      const parts = await run(pieces, { asks: { tools: [look] } })
      const calls = parts.flatMap((p) => (p.type === 'tool-call' ? [p.input] : []))
      expect(calls).toEqual(['{"q":"x"}'])
      expect(textOf(parts)).toBe(words)
    }
    const { content } = await whole([{ type: 'text', text }], { tools: [look] })
    expect(content.flatMap((p) => (p.type === 'tool-call' ? [p.input] : []))).toEqual(['{"q":"x"}'])
    expect(content.flatMap((p) => (p.type === 'text' ? [p.text] : []))).toEqual([words.trim()])
  })

  // Asked for an example, a model shows a call in a code block and nothing
  // else. Flint ran it, the model wondered where the result came from, showed
  // it again, and so on.
  describe('of a call in a code block', () => {
    const shown = '```xml\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>\n```'
    const json = '```json\n{"name":"read_file","arguments":{"path":"a.ts"}}\n```'
    const user = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] })
    const made = (toolCallId: string, path: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'tool-call' as const, toolCallId, toolName: 'read_file', input: { path } }],
    })
    const calls = async (text: string, ...prompt: LanguageModelV3CallOptions['prompt']) => {
      const parts = await run(text.split(/(?<=\s)/), { asks: { prompt } })
      const whole = parts.flatMap((p) => (p.type === 'text-delta' ? p.delta : [])).join('')
      const calls = parts.filter((p) => p.type === 'tool-call')
      expect(whole).toBe(calls.length ? '' : text)
      // Known again by its id as one the server did not read.
      for (const call of calls) expect(call.toolCallId).toMatch(/^call_text_/)
      return calls.length
    }
    it.each([shown, json])('makes a call where nothing says it is an example: %j', async (text) => {
      expect(await calls(text, user('What is in a.ts?'))).toBe(1)
      expect(await calls(text, user('And now?'), made('call_text_x_1', 'b.ts'))).toBe(1)
    })
    it.each([shown, json])('shows it where the same call was just made of text: %j', async (text) => {
      expect(await calls(text, user('Show me a call.'), made('call_text_x_1', 'a.ts'))).toBe(0)
    })
    it.each([shown, json])('shows it where the server reads the calls of the model: %j', async (text) => {
      expect(await calls(text, user('x'), made('call_ca98f56e', 'b.ts'), user('Show me a call.'))).toBe(0)
    })
    it.each([shown, json])('shows it where the person writes about calls: %j', async (text) => {
      expect(await calls(text, user('What does a <tool_call> look like?'))).toBe(0)
      expect(await calls(text, user('What does a <tool_call> look like?'), user('Read a.ts'))).toBe(1)
    })
    it('makes one written among words all the same', async () => {
      const plain = 'I look.\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>'
      const parts = await run([plain], { asks: { prompt: [user('A <tool_call>?'), made('call_1', 'a.ts')] } })
      expect(parts.filter((p) => p.type === 'tool-call')).toHaveLength(1)
    })
  })

  it('makes no call to an unknown tool of a code block nobody closed', async () => {
    const text = `So:\n\`\`\`\n${unknown}`
    const parts = await run([...text])
    expect(textOf(parts)).toBe(text)
    expect(parts.some((p) => p.type === 'tool-call')).toBe(false)
  })

  it.each([...cases.run, ...cases.refuse, ...cases.leave])(
    '$name: is read the same when it comes letter by letter',
    async ({ text, ...rest }) => {
      const parts = await run([...text], { asks: { tools: [look] } })
      const calls = parts.flatMap((p) => (p.type === 'tool-call' ? [[p.toolName, p.input]] : []))
      const expected = 'calls' in rest ? rest.calls : []
      expect(calls).toEqual(
        expected.map(({ name, args }) => [name, typeof args === 'string' ? args : JSON.stringify(args)])
      )
      expect(textOf(parts)).toBe(expected.length ? '' : text)
    }
  )

  it.each([...cases.run, ...cases.refuse, ...cases.leave])(
    '$name: is read the same when it comes in one piece',
    async ({ text, ...rest }) => {
      const { content } = await whole([{ type: 'text', text }], { tools: [look] })
      const calls = content.flatMap((p) => (p.type === 'tool-call' ? [p.toolName] : []))
      expect(calls).toEqual('calls' in rest ? rest.calls.map(({ name }) => name) : [])
      expect(content.filter((p) => p.type === 'text')).toEqual(calls.length ? [] : [{ type: 'text', text }])
    }
  )

  it('takes a call out of the thoughts of a reply in one piece without words', async () => {
    const thought = { type: 'reasoning' as const, text: `Hm. ${unknown.replace('rm_rf', 'look')}` }
    const asks = { tools: [look] }
    const { content, finishReason } = await whole([thought], asks)
    expect(content).toEqual([thought, expect.objectContaining({ toolName: 'look' })])
    expect(finishReason.unified).toBe('tool-calls')
    const said = [thought, { type: 'text' as const, text: 'Done.' }]
    expect((await whole(said, asks)).content).toEqual(said)
    expect((await whole([thought], { ...asks, toolChoice: { type: 'none' } })).content).toEqual([thought])
  })

  it('drops a call where the request asked for words', async () => {
    const parts = await run(['Well. ', unknown], { asks: { toolChoice: { type: 'none' } } })
    expect(textOf(parts)).toBe('Well. ')
    expect(parts.some((p) => p.type === 'tool-call')).toBe(false)
    expect(parts.at(-1)).toMatchObject({ finishReason: { unified: 'stop' } })
  })

  it('restores an unparseable block as text', async () => {
    const text = '<tool_call>{"name":'
    expect(textOf(await run([text]))).toBe(text)
  })

  it('does nothing when the request has no tools', async () => {
    const text = '<tool_call>{"name":"read_file","arguments":{}}</tool_call>'
    const parts = await run([text], { withTools: false })
    expect(textOf(parts)).toBe(text)
  })

  it('stands down when the server already sent a structured tool call', async () => {
    const text = '<tool_call>{"name":"read_file","arguments":{"path":"x"}}</tool_call>'
    const parts = await run([text], {
      extra: [
        { type: 'tool-call', toolCallId: 'native', toolName: 'read_file', input: '{}' },
      ],
    })
    expect(parts.filter((p) => p.type === 'tool-call')).toHaveLength(1)
  })
})

describe('textToolCallMiddleware generate', () => {
  it('replaces a text call with a tool-call part', async () => {
    const mw = textToolCallMiddleware()
    const result = await mw.wrapGenerate!({
      doGenerate: async () =>
        ({
          content: [
            {
              type: 'text',
              text: '[TOOL_CALLS][{"name":"read_file","arguments":{"path":"b"}}]',
            },
          ],
          finishReason: stop,
          usage,
          warnings: [],
        }) as never,
      doStream: async () => {
        throw new Error('unused')
      },
      params: params(),
      model: {} as never,
    })
    expect(result.content).toHaveLength(1)
    expect(result.content[0]).toMatchObject({
      type: 'tool-call',
      toolName: 'read_file',
      input: '{"path":"b"}',
    })
    expect(result.finishReason.unified).toBe('tool-calls')
  })
})
