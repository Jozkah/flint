import { describe, it, expect, vi } from 'vitest'
import type { UIMessage, UIMessageChunk } from 'ai'
import { runTurn, consumeStep, turnsFor, type ToolOutcome } from '../coworkRunner'

const streamOf = (chunks: UIMessageChunk[]): ReadableStream<UIMessageChunk> =>
  new ReadableStream({
    start(c) {
      for (const chunk of chunks) c.enqueue(chunk)
      c.close()
    },
  })

/** A reply from an external agent: its own tool call, run and settled. */
const agentReply = (): UIMessageChunk[] =>
  [
    { type: 'start' },
    { type: 'start-step' },
    {
      type: 'tool-input-available',
      toolCallId: 'a1',
      toolName: 'acp_execute',
      input: { command: 'ls' },
      providerExecuted: true,
      title: 'Run ls',
    },
    {
      type: 'tool-output-available',
      toolCallId: 'a1',
      output: 'README.md',
      providerExecuted: true,
    },
    {
      type: 'tool-input-available',
      toolCallId: 'a2',
      toolName: 'acp_edit',
      input: { path: 'x' },
      providerExecuted: true,
    },
    {
      type: 'tool-output-error',
      toolCallId: 'a2',
      errorText: 'denied',
      providerExecuted: true,
    },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Listed the folder.' },
    { type: 'text-end', id: 't' },
    { type: 'finish-step' },
    { type: 'finish' },
  ] as unknown as UIMessageChunk[]

const sink = () => ({
  onText: vi.fn(),
  onToolStart: vi.fn(),
  onToolArgsDelta: vi.fn(),
  onToolCall: vi.fn(),
})

const user = (text: string): UIMessage =>
  ({ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }) as UIMessage

describe('a Cowork step answered by an external agent', () => {
  it('keeps the agent\'s own calls apart from the calls Flint runs', async () => {
    const s = sink()
    const r = await consumeStep(streamOf(agentReply()), s)
    expect(r.toolCalls).toEqual([])
    expect(r.agentCalls).toEqual([
      {
        toolCallId: 'a1',
        toolName: 'acp_execute',
        input: { command: 'ls' },
        outcome: { output: 'README.md' },
      },
      {
        toolCallId: 'a2',
        toolName: 'acp_edit',
        input: { path: 'x' },
        outcome: { output: 'denied', isError: true },
      },
    ])
    // Shown as running rows while the agent works, but never handed to the
    // run as calls (no shell job is recorded for the agent's command).
    expect(s.onToolStart).toHaveBeenCalledWith('a1', 'acp_execute')
    expect(s.onToolCall).not.toHaveBeenCalled()
  })

  it('shows the agent\'s calls as settled rows', async () => {
    const r = await consumeStep(streamOf(agentReply()), sink())
    const outcomes = new Map<string, ToolOutcome>()
    for (const c of r.agentCalls ?? []) outcomes.set(c.toolCallId, c.outcome!)
    const turns = turnsFor(r, outcomes)
    expect(turns.map((t) => [t.role, t.name, t.status, t.result])).toEqual([
      ['assistant', undefined, undefined, undefined],
      ['tool', 'acp_execute', 'done', 'README.md'],
      ['tool', 'acp_edit', 'done', 'denied'],
    ])
  })

  it('ends the run after one step and dispatches nothing', async () => {
    const dispatch = vi.fn(async (): Promise<ToolOutcome> => ({ output: 'ok' }))
    const onStep = vi.fn()
    let n = 0
    const out = await runTurn({
      messages: [user('list the folder')],
      signal: new AbortController().signal,
      deps: {
        sendStep: vi.fn(async () => streamOf(agentReply())),
        dispatch,
        sink: sink(),
        onStep,
        nextMessageId: () => `m${n++}`,
      },
    })
    expect(out.stoppedBy).toBe('done')
    expect(dispatch).not.toHaveBeenCalled()
    const { outcomes, turns } = onStep.mock.calls[0][0]
    expect([...outcomes.keys()]).toEqual(['a1', 'a2'])
    expect(turns.filter((t: { role: string }) => t.role === 'tool')).toHaveLength(2)
  })
})
