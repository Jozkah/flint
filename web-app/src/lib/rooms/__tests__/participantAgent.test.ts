import { describe, expect, it, vi } from 'vitest'
import type { AcpBackend } from '@/lib/acp/acpStream'
import type { AcpEvent } from '@/lib/acp/acpChunks'

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage: (e: unknown) => void = () => {}
  },
  invoke: vi.fn(async () => null),
}))
vi.mock('@/lib/acp/acpAgents', async (orig) => ({
  ...(await orig<typeof import('@/lib/acp/acpAgents')>()),
  rememberAcpReport: vi.fn(),
}))

import {
  agentKeyFor,
  roomAgentAutoAllow,
  splitForAgent,
  streamAgentReply,
} from '../participantAgent'
import type { StreamReplyInput } from '../callError'
import { AGENT_CONTEXT_WINDOW, knownWindowFor } from '../availability'

const agentModel = {
  id: 'claude-code',
  capabilities: ['tools'],
  acp: { command: 'agent', args: [], env: [] },
} as unknown as Model
const lookup = (name: string) =>
  name === 'acp'
    ? ({ provider: 'acp', active: true, settings: [], models: [agentModel] } as unknown as ModelProvider)
    : undefined

/** A backend whose agent plays `events`, then ends its turn. */
function backendPlaying(events: AcpEvent[]) {
  const backend: AcpBackend = {
    prompt: vi.fn(async (_args, channel) => {
      const ch = channel as unknown as { onmessage: (e: AcpEvent) => void }
      for (const e of events) ch.onmessage(e)
      ch.onmessage({ type: 'done', stopReason: 'end_turn' })
      return { stopReason: 'end_turn' }
    }),
    cancel: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  }
  return backend
}

const input = (over: Partial<StreamReplyInput> = {}): StreamReplyInput => ({
  model: { provider: 'acp', id: 'claude-code' },
  system: 'You are Ada.',
  messages: [
    { role: 'user', content: '[You]: plan it' },
    { role: 'assistant', content: 'Here is a plan.' },
    { role: 'user', content: '[Bo]: looks thin\n\n[Room]: Your turn.' },
  ],
  maxOutputTokens: 1000,
  signal: new AbortController().signal,
  onText: vi.fn(),
  toolContext: {
    roomId: 'r1',
    participantId: 'p1',
    participantName: 'Ada',
    folder: '/repo',
    access: 'read',
    permissionMode: 'ask',
    mcpVariables: { project: 'x' },
  } as StreamReplyInput['toolContext'],
  ...over,
})

describe('a room participant answered by an external agent', () => {
  it('sends only what is new since its own last reply; the rest is context for a fresh session', () => {
    const { text, history } = splitForAgent('You are Ada.', input().messages)
    expect(text).toBe('[Bo]: looks thin\n\n[Room]: Your turn.')
    expect(history).toBe(
      'Your instructions in this room:\nYou are Ada.\n\nRoom: [You]: plan it\n\nYou: Here is a plan.'
    )
  })

  it('keeps one session per room and participant, and none for a one-off call', () => {
    expect(agentKeyFor(input())).toBe('room:r1:p1')
    expect(agentKeyFor(input({ toolContext: undefined }))).toBeNull()
  })

  it('answers permissions itself only in Auto and Bypass', () => {
    const mode = (permissionMode: string) =>
      roomAgentAutoAllow(input({ toolContext: { ...input().toolContext!, permissionMode } as never }))
    expect(['review', 'ask', 'auto', 'bypass'].map(mode)).toEqual([false, false, true, true])
  })

  it('plans with a large window, since the agent manages its own context', () => {
    expect(knownWindowFor({ provider: 'acp', id: 'claude-code' }, lookup)).toBe(AGENT_CONTEXT_WINDOW)
  })

  it('streams the reply and reports the agent\'s tools as activity', async () => {
    const backend = backendPlaying([
      { type: 'tool_call', id: 't1', title: 'Read a.ts', kind: 'read', status: 'pending', input: { path: 'a.ts' } },
      { type: 'tool_call_update', id: 't1', status: 'completed', output: 'code' },
      { type: 'text', text: 'Agreed, ' },
      { type: 'text', text: 'with one change.' },
    ] as AcpEvent[])
    const onText = vi.fn()
    const onToolActivity = vi.fn()
    const res = await streamAgentReply(input({ onText, onToolActivity }), { lookup, backend })
    expect(res.text).toBe('Agreed, with one change.')
    expect(onText).toHaveBeenCalledTimes(2)
    expect(res.toolActivity).toEqual([
      expect.objectContaining({ name: 'acp_read', ok: true, args: { path: 'a.ts' }, output: 'code' }),
    ])
    expect(onToolActivity).toHaveBeenCalledWith(expect.objectContaining({ name: 'acp_read', running: true }))
    expect(backend.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'room:r1:p1',
        cwd: '/repo',
        text: '[Bo]: looks thin\n\n[Room]: Your turn.',
        sessionVars: { project: 'x' },
        autoAllow: false,
      }),
      expect.anything()
    )
  })

  it('starts a paragraph for what the agent writes after a tool', async () => {
    const reads = (id: string) => [
      { type: 'tool_call', id, title: 'Read a.ts', kind: 'read', status: 'pending', input: {} },
      { type: 'tool_call_update', id, status: 'completed', output: 'code' },
    ]
    const backend = backendPlaying([
      { type: 'text', text: 'Let me ' },
      { type: 'text', text: 'look.' },
      ...reads('t1'),
      ...reads('t2'),
      { type: 'text', text: 'It is ' },
      { type: 'text', text: 'blue.' },
    ] as AcpEvent[])
    let live = ''
    const res = await streamAgentReply(input({ onText: (d) => (live += d) }), { lookup, backend })
    expect([res.text, live]).toEqual(Array(2).fill('Let me look.\n\nIt is blue.'))
  })

  it('asks on the room card and answers the agent with the choice', async () => {
    const backend = backendPlaying([
      {
        type: 'permission',
        requestId: 'q1',
        title: 'Edit a.ts',
        options: [
          { optionId: 'y', name: 'Yes', kind: 'allow_once' },
          { optionId: 'n', name: 'No', kind: 'reject_once' },
        ],
      },
    ] as AcpEvent[])
    const ask = vi.fn(async () => false)
    await streamAgentReply(input(), { lookup, backend, ask })
    await vi.waitFor(() => expect(backend.reply).toHaveBeenCalledWith('room:r1:p1', 'q1', 'n'))
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('closes the session of a one-off call', async () => {
    const backend = backendPlaying([{ type: 'text', text: 'summary' }] as AcpEvent[])
    const close = vi.fn(async () => {})
    const res = await streamAgentReply(
      input({ toolContext: undefined, messages: [{ role: 'user', content: 'Summarise' }] }),
      { lookup, backend, close, newId: () => 'one' }
    )
    expect(res.text).toBe('summary')
    expect(close).toHaveBeenCalledWith('room-call:one')
  })

  it('turns an agent failure into a provider error, and a missing agent into unavailable', async () => {
    const failing: AcpBackend = {
      ...backendPlaying([]),
      prompt: vi.fn(async () => {
        throw 'The agent exited.'
      }),
    }
    await expect(streamAgentReply(input(), { lookup, backend: failing })).rejects.toMatchObject({
      kind: 'provider',
      message: 'The agent exited.',
    })
    await expect(
      streamAgentReply(input({ model: { provider: 'acp', id: 'gone' } }), { lookup })
    ).rejects.toMatchObject({ kind: 'unavailable' })
  })
})
