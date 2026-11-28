import { describe, expect, it } from 'vitest'
import {
  AcpChunkMapper,
  acpToolName,
  planText,
  transcriptOf,
} from '@/lib/acp/acpChunks'

describe('AcpChunkMapper', () => {
  it('opens one text block for consecutive chunks and closes it on finish', () => {
    const m = new AcpChunkMapper()
    const chunks = [
      ...m.map({ type: 'text', text: 'Hel' }),
      ...m.map({ type: 'text', text: 'lo' }),
      ...m.finish(false),
    ]
    expect(chunks.map((c) => c.type)).toEqual([
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
    ])
    const ids = new Set(chunks.map((c) => (c as { id: string }).id))
    expect(ids.size).toBe(1)
  })

  it('switches between reasoning and text in the order the agent worked', () => {
    const m = new AcpChunkMapper()
    const types = [
      ...m.map({ type: 'thought', text: 'thinking' }),
      ...m.map({ type: 'text', text: 'answer' }),
      ...m.finish(false),
    ].map((c) => c.type)
    expect(types).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-end',
    ])
  })

  it('shows tool calls as provider-executed parts and settles them once', () => {
    const m = new AcpChunkMapper()
    const call = m.map({
      type: 'tool_call',
      id: 't1',
      title: 'Read file',
      kind: 'read',
      status: 'pending',
      input: { path: '/a' },
    })
    expect(call).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 't1',
        toolName: 'acp_read',
        input: { path: '/a' },
        providerExecuted: true,
        title: 'Read file',
      },
    ])
    expect(m.map({ type: 'tool_call_update', id: 't1', status: 'in_progress' })).toEqual([])
    expect(
      m.map({ type: 'tool_call_update', id: 't1', status: 'completed', output: 'body' })
    ).toEqual([
      { type: 'tool-output-available', toolCallId: 't1', output: 'body', providerExecuted: true },
    ])
    expect(m.map({ type: 'tool_call_update', id: 't1', status: 'completed' })).toEqual([])
    expect(m.finish(false)).toEqual([])
  })

  it('closes open text before a tool call and fails calls left running', () => {
    const m = new AcpChunkMapper()
    m.map({ type: 'text', text: 'let me look' })
    const call = m.map({ type: 'tool_call', id: 't', title: 'Run', kind: 'execute' })
    expect(call[0].type).toBe('text-end')
    expect(call[1]).toMatchObject({ type: 'tool-input-available', toolName: 'acp_execute' })
    expect(m.finish(true)).toEqual([
      { type: 'tool-output-error', toolCallId: 't', errorText: 'Stopped.', providerExecuted: true },
    ])
  })

  it('reports a failed call as an output error', () => {
    const m = new AcpChunkMapper()
    m.map({ type: 'tool_call', id: 't', title: 'Edit' })
    expect(m.map({ type: 'tool_call_update', id: 't', status: 'failed', output: 'denied' })).toEqual([
      { type: 'tool-output-error', toolCallId: 't', errorText: 'denied', providerExecuted: true },
    ])
  })

  it('shows an update for a call it never saw', () => {
    const m = new AcpChunkMapper()
    const out = m.map({ type: 'tool_call_update', id: 'x', status: 'completed', output: 'ok' })
    expect(out.map((c) => c.type)).toEqual(['tool-input-available', 'tool-output-available'])
  })

  it('maps nothing for session, permission and notice events', () => {
    const m = new AcpChunkMapper()
    expect(m.map({ type: 'session', sessionId: 's', fresh: true })).toEqual([])
    expect(m.map({ type: 'notice', message: 'x' })).toEqual([])
  })
})

describe('helpers', () => {
  it('names tools by kind', () => {
    expect(acpToolName('read')).toBe('acp_read')
    expect(acpToolName(undefined)).toBe('acp_other')
    expect(acpToolName('switch-mode')).toBe('acp_switch_mode')
  })

  it('writes a plan as a checklist', () => {
    expect(
      planText([
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'in_progress' },
        { content: 'c', status: 'pending' },
      ])
    ).toBe('[x] a\n[~] b\n[ ] c')
  })

  it('builds a transcript of the text parts', () => {
    expect(
      transcriptOf([
        { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', parts: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'hello' }] },
        { role: 'assistant', parts: [{ type: 'tool-x' }] },
      ])
    ).toBe('User: hi\n\nAssistant: hello')
  })
})
