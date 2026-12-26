import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema, streamText, tool, type LanguageModel, type UIMessageChunk } from 'ai'
import {
  answers,
  calls,
  delta,
  drops,
  httpError,
  readsPromptFor,
  says,
  sends,
  serverOf,
  settled,
} from '@/test/scriptedServer'
import { attend } from '../attendModel'
import { forgetServers, withPatience, type Waiting } from '../patientModel'

const write = tool({
  description: 'write a file',
  inputSchema: jsonSchema<{ path: string }>({
    type: 'object',
    properties: { path: { type: 'string' } },
  }),
})

async function chunksOf(model: LanguageModel, onWait?: (w: Waiting | null) => void) {
  const attended = attend(withPatience(model, { resume: 'user-turn' }), {
    onWait,
    abandoned: (id, name) => [
      { type: 'tool-input-error', toolCallId: id, toolName: name, input: {}, errorText: 'lost' },
    ],
  })
  const result = streamText({ model: attended.model, prompt: 'go', tools: { write }, maxRetries: 0 })
  const out: UIMessageChunk[] = []
  for await (const chunk of attended.through(result.toUIMessageStream())) out.push(chunk)
  return out
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetServers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('attending to a reply', () => {
  it('leaves an undisturbed one exactly as it is', async () => {
    const plain = serverOf([answers('hi')])
    const bare = streamText({ model: plain.model, prompt: 'go', tools: { write } })
    const expected: UIMessageChunk[] = []
    for await (const chunk of bare.toUIMessageStream()) expected.push(chunk)
    expect(await settled(chunksOf(serverOf([answers('hi')]).model))).toEqual(expected)
  })

  it('shows activity while it waits, so the silence is not taken for a stall', async () => {
    const waits: (Waiting | null)[] = []
    const { model } = serverOf([httpError(503, 'down'), httpError(503, 'down'), answers('ok')])
    const chunks = await settled(chunksOf(model, (w) => waits.push(w)))
    expect(chunks.filter((c) => c.type === 'message-metadata').length).toBeGreaterThanOrEqual(2)
    expect(waits.at(0)?.reason).toBe('down')
    expect(waits.at(-1)).toBeNull()
  })

  it('shows activity while the server is still reading the prompt', async () => {
    const { model } = serverOf([readsPromptFor(30, says('ok'), delta({}, 'stop'))])
    const chunks = await settled(chunksOf(model))
    expect(chunks.filter((c) => c.type === 'message-metadata').length).toBeGreaterThanOrEqual(25)
    expect(chunks.map((c) => c.type)).not.toContain('raw')
  })

  it('settles a call that was lost half-written, after it was shown and before the next', async () => {
    const { model } = serverOf([
      drops([calls('call_1', 'write', '{"path":"a')]),
      sends(calls('call_2', 'write', '{"path":"a.txt"}'), delta({}, 'tool_calls')),
    ])
    const chunks = await settled(chunksOf(model))
    const steps = chunks
      .filter((c) => 'toolCallId' in c && c.type !== 'tool-input-delta')
      .map((c) => `${c.type} ${(c as { toolCallId: string }).toolCallId}`)
    expect(steps).toEqual([
      'tool-input-start call_1',
      'tool-input-error call_1',
      'tool-input-start call_2',
      'tool-input-available call_2',
    ])
  })

  it('settles it too when nothing comes after', async () => {
    const { model } = serverOf([
      drops([calls('call_1', 'write', '{"path":"a.txt"}'), calls('call_2', 'write', '{"pa', 1)]),
    ])
    const chunks = await settled(chunksOf(model))
    expect(chunks.filter((c) => c.type === 'tool-input-error')).toMatchObject([
      { toolCallId: 'call_2' },
    ])
  })
})
