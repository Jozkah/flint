/**
 * Turns in which the model may not call tools, in a conversation in which it
 * did: the message that closes a Cowork run, the last step of a room turn, a
 * chat whose tools were turned off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chat, cowork, net, room, says as asks, selects, type Service } from '@/test/surfaces'
import { invoke } from '@tauri-apps/api/core'
import { generateText, jsonSchema, tool, type ModelMessage } from 'ai'
import { answers, httpError, scripted, sends, calls as calling, delta, type Sent } from '@/test/scriptedServer'
import { calls, claudeServer, says, thinks, type Sent as Asked } from '@/test/claudeServer'
import { ModelFactory } from '../model-factory'

const claude: Service = {
  provider: 'anthropic',
  base_url: 'https://api.anthropic.com/v1',
  model: 'claude-opus-5-6',
}
const gateway: Service = {
  provider: 'litellm',
  base_url: 'https://llm.example.com/v1',
  model: 'bedrock/claude',
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const mayCall = (sent: Asked) =>
  (sent as { tool_choice?: { type: string } }).tool_choice?.type !== 'none'

describe('Claude', () => {
  it('writes the message that closes a Cowork run with the tools still in view', async () => {
    selects(claude)
    let n = 0
    const server = claudeServer([
      (sent) =>
        sent.tools?.length && mayCall(sent)
          ? [thinks('again'), calls(`toolu_${++n}`, 'look', { q: 'x' })]
          : [says('I looked five times and found nothing new.')],
    ])
    net.fetch = server.fetch
    const { outcome } = await cowork([asks('go')])
    expect(outcome.stoppedBy).toBe('loop')
    expect(JSON.stringify(outcome.messages.at(-1))).toContain('I looked five times')
    // Taking the tools away would have been another conversation to the model.
    expect(server.refused).toEqual([])
    expect(server.sent.at(-1)).toMatchObject({
      tools: [{ name: 'look' }],
      tool_choice: { type: 'none' },
    })
  })
})

/** What LiteLLM says for the models it runs on Bedrock. */
const forBedrock = ({ messages, tools, choice }: Sent) => {
  if (choice === 'none') {
    return httpError(
      400,
      "litellm.UnsupportedParamsError: Bedrock doesn't support tool_choice=none. To drop it from the call, set `litellm.drop_params = True."
    )
  }
  if (messages.some((m) => m.tool_calls) && tools.length === 0) {
    return httpError(
      400,
      "litellm.UnsupportedParamsError: Bedrock doesn't support tool calling without `tools=` param specified. Pass `tools=` param OR set `litellm.modify_params = True` // `litellm_settings::modify_params: True` to add dummy tool to the request."
    )
  }
  return undefined
}
const looks = (id: string) => sends(calling(id, 'look', '{"q":"x"}'), delta({}, 'tool_calls'))

describe('a gateway that wants the tools of past calls', () => {
  it('answers a chat whose tools were turned off', async () => {
    selects(gateway)
    const server = scripted([looks('c1'), answers('found it'), answers('two'), answers('three')], forBedrock)
    net.fetch = server.fetch
    const chat = new Chat()
    expect(await chat.say('hi')).toBe('found it')
    chat.tools = {}
    expect(await chat.say('again')).toBe('two')
    expect(chat.error).toBeUndefined()
    const refused = server.refused.length
    expect(await chat.say('and again')).toBe('three')
    expect(server.refused).toHaveLength(refused)
  })

  it('writes the message that closes a Cowork run', async () => {
    selects(gateway)
    let n = 0
    const server = scripted(
      [
        (sent) =>
          JSON.stringify(sent.messages).includes('Flint stopped tool use')
            ? answers('I give up.')(sent)
            : looks(`c${++n}`)(sent),
      ],
      forBedrock
    )
    net.fetch = server.fetch
    const { outcome } = await cowork([asks('go')])
    expect(outcome.stoppedBy).toBe('loop')
    expect(JSON.stringify(outcome.messages.at(-1))).toContain('I give up.')
  })

  it('lets a participant of a room that used up its steps still say something', async () => {
    let n = 0
    const server = scripted(
      [
        (sent) =>
          JSON.stringify(sent.messages[0]).includes('used all your tool steps')
            ? answers(`What I have so far, ${n}.`)(sent)
            : looks(`c${++n}`)(sent),
      ],
      forBedrock
    )
    net.fetch = server.fetch
    const said = await room(gateway, 2)
    expect(said.map(([status]) => status)).toEqual(['complete', 'complete'])
  })
})

it('keeps what was called and found in view on Bedrock, which has no such turn', async () => {
  vi.useRealTimers()
  vi.mocked(invoke).mockResolvedValue({ headers: {} })
  const sent: Record<string, unknown>[] = []
  net.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return new Response('{"message":"enough"}', { status: 400 })
  }) as unknown as typeof fetch
  const model = await ModelFactory.createModel('us.anthropic.claude-sonnet-5-5', {
    provider: 'bedrock',
    active: true,
    api_key: 'k',
    settings: [],
    base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    models: [{ id: 'us.anthropic.claude-sonnet-5-5', capabilities: ['tools'] }],
  } as never)
  const messages: ModelMessage[] = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'look', input: {} }] },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'look', output: { type: 'text', value: 'a clue' } },
      ],
    },
  ]
  const look = tool({ description: 'look', inputSchema: jsonSchema<{ q: string }>({ type: 'object' }) })
  await generateText({ model, messages, tools: { look }, toolChoice: 'none', maxRetries: 0 }).catch(() => {})
  expect(JSON.stringify(sent[0].messages)).toContain('a clue')
  expect(sent[0]).toHaveProperty('toolConfig.tools')
})
