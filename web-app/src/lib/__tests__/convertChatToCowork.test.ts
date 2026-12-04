import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadMessage } from '@janhq/core'

const threadsState = vi.hoisted(() => ({ threads: {} as Record<string, unknown> }))
const messagesState = vi.hoisted(() => ({ all: [] as unknown[] }))
const coworkState = vi.hoisted(() => ({
  createFromTurns: vi.fn(() => 'session-1'),
  setModel: vi.fn(),
  setFolder: vi.fn(),
}))
vi.mock('@/hooks/useThreads', () => ({ useThreads: { getState: () => threadsState } }))
vi.mock('@/hooks/useMessages', () => ({
  useMessages: { getState: () => ({ getMessages: () => messagesState.all }) },
}))
vi.mock('@/hooks/useCoworkSessions', () => ({
  useCoworkSessions: { getState: () => coworkState },
}))

import {
  chatToTurns,
  convertChatToCowork,
  createCoworkFromConversion,
  inferFolder,
  loadChatConversion,
  planChatConversion,
} from '../convertChatToCowork'

const msg = (id: string, role: string, parts: unknown[], parent: string | null) =>
  ({
    id,
    thread_id: 't1',
    role,
    content: parts,
    created_at: 1,
    metadata: { parentId: parent },
  }) as unknown as ThreadMessage
const text = (value: string) => ({ type: 'text', text: { value, annotations: [] } })
const call = (
  id: string,
  name: string,
  input: unknown,
  output?: unknown,
  extra: object = {}
) => ({
  type: 'tool_call',
  tool_call_id: id,
  tool_name: name,
  input,
  ...(output === undefined ? {} : { output }),
  ...extra,
})

beforeEach(() => {
  threadsState.threads = { t1: { id: 't1', title: 'Cache bug' } }
  messagesState.all = []
  coworkState.createFromTurns.mockClear()
  coworkState.setModel.mockClear()
  coworkState.setFolder.mockClear()
})

describe('chatToTurns', () => {
  it('keeps user and assistant text and drops reasoning parts', () => {
    const turns = chatToTurns([
      msg('u1', 'user', [text('hi')], null),
      msg(
        'a1',
        'assistant',
        [{ type: 'reasoning', text: { value: 'hmm' } }, text('hello')],
        'u1'
      ),
    ])
    expect(turns).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
  })

  it('carries tool calls and their results as tool rows after the reply text', () => {
    const turns = chatToTurns([
      msg('u1', 'user', [text('look at the hypervisor')], null),
      msg(
        'a1',
        'assistant',
        [
          text('Reading it.'),
          call(
            'c1',
            'read_file',
            { path: 'C:\\hv\\vmx.c' },
            { content: [{ type: 'text', text: 'int main' }] }
          ),
          call('c2', 'list_directory', { path: 'C:\\hv' }, undefined, {
            error_text: 'denied',
          }),
        ],
        'u1'
      ),
    ])
    expect(turns.slice(1)).toEqual([
      { role: 'assistant', content: 'Reading it.' },
      expect.objectContaining({
        role: 'tool',
        callId: 'c1',
        name: 'read_file',
        args: { path: 'C:\\hv\\vmx.c' },
        result: 'int main',
        toolState: 'succeeded',
        status: 'done',
      }),
      expect.objectContaining({
        role: 'tool',
        callId: 'c2',
        result: 'denied',
        isError: true,
        toolState: 'failed',
      }),
    ])
  })

  it('keeps text and tool calls in the order the reply made them', () => {
    const turns = chatToTurns([
      msg(
        'a1',
        'assistant',
        [text('Looking.'), call('c1', 'read_file', { path: '/a' }, 'A'), text('Done.')],
        null
      ),
    ])
    expect(turns.map((t) => [t.role, t.content || t.callId])).toEqual([
      ['assistant', 'Looking.'],
      ['tool', 'c1'],
      ['assistant', 'Done.'],
    ])
  })

  it('reads legacy metadata tool calls without duplicating content ones', () => {
    const m = msg('a1', 'assistant', [call('c1', 'read_file', { path: '/a' }, 'A')], null)
    ;(m.metadata as Record<string, unknown>).tool_calls = [
      {
        tool: { id: 'c1', function: { name: 'read_file', arguments: '{}' } },
        response: { content: [{ type: 'text', text: 'A' }] },
      },
      {
        tool: { id: 'c2', function: { name: 'grep', arguments: '{"path":"/b"}' } },
        response: { content: [{ type: 'text', text: 'B' }] },
      },
    ]
    const turns = chatToTurns([m])
    expect(turns.map((t) => [t.callId, t.result, t.args])).toEqual([
      ['c1', 'A', { path: '/a' }],
      ['c2', 'B', { path: '/b' }],
    ])
  })

  it('closes an unfinished call and counts tool images and attachments as lost', () => {
    const losses = { attachments: 0, toolImages: 0, unfinishedToolCalls: 0 }
    const turns = chatToTurns(
      [
        msg(
          'u1',
          'user',
          [text('x'), { type: 'input_audio', input_audio: { data: 'AA', format: 'wav' } }],
          null
        ),
        msg(
          'a1',
          'assistant',
          [
            call('c1', 'shot', {}, [
              { type: 'image', data: 'AAA', mimeType: 'image/png' },
              { type: 'text', text: 'ok' },
            ]),
            call('c2', 'slow', {}),
          ],
          'u1'
        ),
      ],
      undefined,
      losses
    )
    expect(losses).toEqual({ attachments: 1, toolImages: 1, unfinishedToolCalls: 1 })
    expect(turns[1].result).toContain('ok')
    expect(turns[1].result).not.toContain('AAA')
    expect(turns[2]).toMatchObject({ isError: true, toolState: 'cancelled' })
  })

  it('carries inline text attachments as the model saw them', () => {
    const m = msg('u1', 'user', [text('see file')], null)
    ;(m.metadata as Record<string, unknown>).inline_file_contents = [
      { name: 'notes.md', content: 'todo' },
    ]
    expect(chatToTurns([m])[0].content).toBe('see file\n\nFile: notes.md\ntodo')
  })

  it('carries data-URL images on user turns only', () => {
    const losses = { attachments: 0, toolImages: 0, unfinishedToolCalls: 0 }
    const turns = chatToTurns(
      [
        msg(
          'u1',
          'user',
          [
            text('look'),
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
            { type: 'image_url', image_url: { url: 'https://x/y.png' } },
          ],
          null
        ),
      ],
      undefined,
      losses
    )
    expect(turns[0].images).toEqual(['data:image/png;base64,AAA'])
    expect(losses.attachments).toBe(1)
  })

  it('skips rows with nothing to show', () => {
    expect(chatToTurns([msg('u1', 'user', [], null)])).toEqual([])
  })
})

describe('inferFolder', () => {
  const tool = (args: unknown) => ({ role: 'tool' as const, content: '', args })

  it('finds the deepest shared Windows folder, case-insensitively', () => {
    expect(
      inferFolder([
        tool({ path: 'C:\\Dev\\hv\\src\\vmx.c' }),
        tool({ path: 'c:\\dev\\hv\\inc' }),
        tool({ paths: ['C:/Dev/hv/README.md'] }),
      ])
    ).toBe('C:\\Dev\\hv')
  })

  it('uses the folder of a single file', () => {
    expect(inferFolder([tool({ path: '/home/u/hv/main.c' })])).toBe('/home/u/hv')
  })

  it('ignores relative paths and non-path keys, and refuses a bare root', () => {
    expect(inferFolder([tool({ path: 'src/a.c', query: '/etc/passwd' })])).toBeNull()
    expect(inferFolder([tool({ path: 'C:\\a' }), tool({ path: 'D:\\b' })])).toBeNull()
    expect(inferFolder([tool({ path: '/a' }), tool({ path: '/b' })])).toBeNull()
  })
})

describe('planChatConversion', () => {
  it('carries the model, counts rows and guesses the folder', () => {
    const plan = planChatConversion(
      [
        msg('u1', 'user', [text('hi')], null),
        msg(
          'a1',
          'assistant',
          [
            text('ok'),
            call('c1', 'read_file', { path: '/w/p/a.c' }, 'x'),
            call('c2', 'read_file', { path: '/w/p/b/c.c' }, 'y'),
          ],
          'u1'
        ),
      ],
      { title: 'HV', model: { id: 'qwen', provider: 'llamacpp' } }
    )
    expect(plan.model).toEqual({ provider: 'llamacpp', id: 'qwen' })
    expect(plan.counts).toEqual({ messages: 2, toolCalls: 2 })
    expect(plan.folderGuess).toBe('/w/p')
  })
})

describe('createCoworkFromConversion', () => {
  it('sets the model and the chosen folder on the new session', async () => {
    messagesState.all = [msg('u1', 'user', [text('hi')], null)]
    threadsState.threads = {
      t1: { id: 't1', title: 'HV', model: { id: 'm', provider: 'p' } },
    }
    const plan = await loadChatConversion('t1', async () => [])
    expect(createCoworkFromConversion(plan!, 'C:\\hv')).toBe('session-1')
    expect(coworkState.setModel).toHaveBeenCalledWith('session-1', {
      provider: 'p',
      id: 'm',
    })
    expect(coworkState.setFolder).toHaveBeenCalledWith('session-1', 'C:\\hv')
  })
})

describe('convertChatToCowork', () => {
  it('creates a session titled like the chat', async () => {
    messagesState.all = [msg('u1', 'user', [text('hi')], null)]
    const id = await convertChatToCowork('t1', async () => [])
    expect(id).toBe('session-1')
    expect(coworkState.createFromTurns).toHaveBeenCalledWith('Cache bug', [
      { role: 'user', content: 'hi' },
    ])
    expect(coworkState.setFolder).not.toHaveBeenCalled()
  })

  it('loads messages from disk when none are in memory', async () => {
    const load = vi.fn(async () => [msg('u1', 'user', [text('hi')], null)])
    expect(await convertChatToCowork('t1', load)).toBe('session-1')
    expect(load).toHaveBeenCalledWith('t1')
  })

  it('returns null for an empty or unknown chat', async () => {
    expect(await convertChatToCowork('t1', async () => [])).toBeNull()
    expect(await convertChatToCowork('nope', async () => [])).toBeNull()
    expect(coworkState.createFromTurns).not.toHaveBeenCalled()
  })
})
