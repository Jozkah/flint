// Cowork, Rooms and approvals as the remote gives them, next to the desktop.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  read: vi.fn(),
  room: { room: {}, journal: [] as unknown[] },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@janhq/tauri-plugin-agent-tools-api', async (original) => ({
  ...(await original<object>()),
  projectReadFile: h.read,
  projectListDir: vi.fn(async (_d: string, root: string) => ({ entries: [{ name: root, relPath: root, isDir: false }], truncated: false })),
  sessionWorkspacePath: async (_d: string, id: string) => `C:/data/sandbox/${id}`,
}))
vi.mock('@/lib/assetPath', () => ({ toAssetUrl: async (p: string) => `asset://${p}` }))
vi.mock('@/hooks/useServiceHub', () => ({ getServiceHub: () => ({ app: () => ({ getJanDataFolder: async () => 'C:/data' }) }) }))
vi.mock('@/lib/rooms/persistence', () => ({ getRoomPersistence: () => ({ getRoom: async () => h.room, listRooms: async () => [] }) }))

import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useCoworkUserEdits } from '@/hooks/useCoworkUserEdits'
import { useCoworkWorktrees } from '@/hooks/useCoworkWorktrees'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { i18n } from '@/i18n/react-i18next-compat'
import { useRoomsStore } from '@/lib/rooms/store'
import { coworkExtras } from '../appExtrasCowork'
import { approvalOf, todosOf } from '../details'
import { startRemoteEventForwarding } from '../events'
import { appSources } from '../sources'

const wrote = (path: string, id = 't1') => ({
  role: 'tool',
  id,
  name: 'write',
  args: { path, content: '<h1>Hi</h1>' },
  content: `Created ${path}`,
  result: `Created ${path}`,
  status: 'done',
})
const session = (over: Record<string, unknown>) =>
  useCoworkSessions.setState({ sessions: [{ id: 'w1', title: 'S', folder: null, turns: [], messages: [], updated: 1, ...over }] } as never)
const files: Record<string, string> = {}

beforeEach(() => {
  vi.clearAllMocks()
  for (const k of Object.keys(files)) delete files[k]
  h.read.mockImplementation(async (_d: string, root: string, rel: string) => {
    const content = files[`${root}/${rel}`]
    if (content === undefined) throw new Error('not found')
    return { content, oversized: false, binary: false }
  })
  vi.stubGlobal('fetch', async (url: string) => {
    const content = files[url.replace('asset://', '')]
    return content === undefined ? new Response('', { status: 404 }) : new Response(content)
  })
  useCoworkWorktrees.setState({ bySession: {} } as never)
  useCoworkUserEdits.setState({ bySession: {} } as never)
  useRoomsStore.setState({ summaries: [], runningRoomIds: [], room: null } as never)
})

describe('a Cowork transcript', () => {
  it('names the documents sent with a question', () => {
    const line = i18n.t('common:coworkHelpers.attached', { names: 'notes.txt, plan.md' })
    session({ turns: [{ role: 'user', content: `Where is the key?\n\n${line}` }] })
    expect(appSources.coworkMessages('w1')).toMatchObject([
      {
        text: 'Where is the key?',
        attachments: [
          { name: 'notes.txt', kind: 'file' },
          { name: 'plan.md', kind: 'file' },
        ],
      },
    ])
  })

  // What goes to the model is cut down and annotated; that is not the transcript.
  it('is the one the computer shows, not what the model gets', () => {
    const usage = { prompt_tokens: 1 }
    session({
      turns: [
        { role: 'user', content: 'Write a story.' },
        { role: 'assistant', content: 'First a file.', usage },
        wrote('story.md'),
        { role: 'assistant', content: 'Done.', usage },
        { role: 'user', content: 'Go on.', hidden: true },
        { role: 'user', content: 'Thanks.' },
      ],
      messages: [
        { id: 's', role: 'user', parts: [{ type: 'text', text: 'Summary of the conversation so far' }], metadata: { compaction: {} } },
      ],
    })
    const shown = appSources.coworkMessages('w1')!
    expect(shown.map((m) => [m.role, m.text, (m.tools ?? []).length])).toEqual([
      ['user', 'Write a story.', 0],
      ['assistant', 'First a file.', 1],
      ['assistant', 'Done.', 0],
      ['user', 'Thanks.', 0],
    ])
    expect(new Set(shown.map((m) => m.id)).size).toBe(4)
  })
})

describe('the files of a Cowork session', () => {
  it.each([
    ['without a folder', {}],
    ['that may only review its folder', { folder: 'C:/work', access: 'review-only' }],
  ])('opens a file made in a session %s', async (_, over) => {
    files['C:/data/sandbox/w1/calc.py'] = 'def area(w, h): return w * h'
    session({ ...over, turns: [{ ...wrote('calc.py'), diff: '+1 def area(w, h): return w * h' }] })
    expect(await coworkExtras.coworkFile('w1', 'calc.py')).toMatchObject({
      status: 'ready',
      content: 'def area(w, h): return w * h',
      touched: ['calc.py'],
    })
    files['C:/data/sandbox/w1/other.py'] = 'x'
    expect(await coworkExtras.coworkFile('w1', 'other.py')).toMatchObject({ status: 'missing', content: '' })
  })

  it('previews a page made in a session without a folder', async () => {
    files['C:/data/sandbox/w1/radar.html'] = '<h1>Radar</h1>'
    session({ turns: [wrote('radar.html')] })
    expect(await coworkExtras.coworkPreview('w1')).toMatchObject({ kind: 'html', content: '<h1>Radar</h1>' })
  })

  it('previews what a review-only session made, not the folder’s own file', async () => {
    files['C:/data/sandbox/w1/radar.html'] = 'new'
    files['C:/work/radar.html'] = 'old'
    session({ folder: 'C:/work', access: 'review-only', turns: [wrote('radar.html')] })
    expect((await coworkExtras.coworkPreview('w1'))?.content).toBe('new')
  })

  it('reads a worktree session’s files from its worktree', async () => {
    files['C:/data/worktrees/w1/radar.html'] = 'tree'
    files['C:/work/radar.html'] = 'old'
    session({ folder: 'C:/work', access: 'managed-worktree', turns: [wrote('radar.html')] })
    useCoworkWorktrees.setState({ bySession: { w1: { path: 'C:/data/worktrees/w1', branch: 'b', kind: 'worktree' } } } as never)
    expect((await coworkExtras.coworkPreview('w1'))?.content).toBe('tree')
    expect((await coworkExtras.coworkFile('w1', 'radar.html'))?.content).toBe('tree')
    expect((await coworkExtras.coworkFiles('w1'))?.root).toBe('C:/data/worktrees/w1')
  })

  it('reads nothing from the sandbox that the session did not make', async () => {
    files['C:/data/sandbox/w1/.flint/secret.txt'] = 'no'
    session({ turns: [wrote('radar.html')] })
    expect((await coworkExtras.coworkPreview('w1', '.flint/secret.txt'))?.content).toBeNull()
    expect((await coworkExtras.coworkPreview('w1', '../w2/radar.html'))?.content).toBeNull()
  })
})

describe('a Cowork session’s side panel', () => {
  it('keeps the subagents of a finished run after a restart', () => {
    session({ subagents: [{ runId: 'r1', name: 'scout', status: 'done', startedAt: 1, turns: [] }] })
    expect(appSources.coworkActivity?.('w1')?.subagents.map((s) => s.name)).toEqual(['scout'])
  })

  it('lists the changes the desktop lists: saves by hand too, Flint’s own files not', async () => {
    const written = (path: string, id: string) => ({ ...wrote(path, id), diff: '+1 a' })
    session({ folder: 'C:/work', turns: [written('a.md', 't1'), written('C:/data/sandbox/w1/.flint/memory.md', 't2')] })
    useCoworkUserEdits.getState().record('w1', { path: 'b.md', writtenPath: 'b.md', where: 'real', diff: '+1 b', at: 1 })
    const changes = await appSources.coworkChanges?.('w1')
    expect(changes?.files.map((f) => f.path)).toEqual(['a.md', 'b.md'])
  })

  it('counts a dropped to-do as finished', () => {
    const list = { phases: [{ tasks: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'abandoned' }] }] }
    expect(todosOf(list as never).map((t) => t.status)).toEqual(['completed', 'completed'])
  })
})

describe('approvals', () => {
  const t = (key: string) => key
  const ask = (over: object) => approvalOf({ requestId: 'q', threadId: 'w1', toolName: 'write', input: { path: 'a.env', content: 'KEY=abc123' }, ...over }, t)

  it('warns about a secret and never sends it', () => {
    const a = ask({ secret: [{ file: 'a.env', line: 1, rule: 'Generic key', snippet: 'KEY=***' }], shownInput: { path: 'a.env', content: 'KEY=***' } })
    expect(a.title).toBe('permissions:secretWrite.title')
    expect(a.allowLabel).toBe('permissions:secretWrite.writeAnyway')
    expect(a.scopes.map((s) => s.scope)).toEqual(['once'])
    expect(a.found).toEqual([{ where: 'a.env:1', rule: 'Generic key', snippet: 'KEY=***' }])
    expect(JSON.stringify(a)).not.toContain('abc123')
  })

  it('offers no yes for a request whose run is gone', () => {
    expect(ask({ held: 'room paused' })).toMatchObject({ scopes: [], denyLabel: 'rooms:approvals.dismiss', why: 'rooms:approvals.heldHint' })
  })

  it('sends the folder question to the computer, where the folder is picked', () => {
    expect(ask({ toolName: 'attach_folder', input: {} })).toMatchObject({
      title: 'permissions:childApprovals.attachFolder.title',
      denyLabel: 'permissions:childApprovals.attachFolder.decline',
      scopes: [],
      onComputer: true,
    })
  })

  it('passes on the choice a request asks for', () => {
    const choice = { question: 'How?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], defaultId: 'a' }
    expect(ask({ choice }).choice).toEqual(choice)
  })

  it('tells the phone when a request can only be answered on its card', async () => {
    const events: { type: string; openToAnswer?: boolean }[] = []
    const stop = startRemoteEventForwarding((e) => void events.push(e as never))
    void useToolApprovalRequests.getState().requestApproval('tc1', 'create_campaign', 'w1', undefined, { choice: { question: 'How?', options: [{ id: 'a', label: 'A' }], defaultId: 'a' } })
    void useToolApprovalRequests.getState().requestApproval('tc2', 'bash', 'w1', undefined, { input: { command: 'ls' } })
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'approval.requested').map((e) => Boolean(e.openToAnswer))).toEqual([true, false]))
    stop()
  })

  it('names the room a request came from', async () => {
    useRoomsStore.setState({ summaries: [{ id: 'r1', title: 'R', status: 'paused', updatedAt: 1 }] } as never)
    const events: { type: string; kind?: string }[] = []
    const stop = startRemoteEventForwarding((e) => void events.push(e as never))
    void useToolApprovalRequests.getState().requestApproval('tc', 'bash', 'r1', undefined, { input: { command: 'ls' }, origin: 'Ada' })
    await vi.waitFor(() => expect(events.find((e) => e.type === 'approval.requested')).toMatchObject({ kind: 'room' }))
    stop()
  })
})

describe('a room’s transcript', () => {
  const said = (id: string, over: object) => ({
    type: 'message',
    message: { id, kind: 'speech', text: '', status: 'complete', createdAt: 1, author: { kind: 'participant', participantId: 'p', name: 'Tomas' }, ...over },
  })

  it('leaves out a turn that only ended the discussion, as the computer does', async () => {
    const answer = said('m1', { seq: 1, text: 'The bridge stays open.' })
    const empty = said('m2', { seq: 2 })
    const other = said('m3', { seq: 3, text: 'Agreed.' })
    const ended = said('m4', { seq: 4, kind: 'system', author: { kind: 'system' }, note: { key: 'objectiveMet' } })
    const shown = async (...journal: unknown[]) => {
      h.room = { room: { participants: [] }, journal }
      return (await appSources.roomMessages('r1')).map((m) => m.id)
    }
    expect(await shown(answer, empty, ended)).toEqual(['m1', 'm4'])
    // Any other empty turn is still explained.
    expect(await shown(answer, empty, other, ended)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('says why a reply has no text, as the computer does', async () => {
    h.room = {
      room: { participants: [] },
      journal: [
        said('m1', { finishReason: 'length', usage: { inputTokens: 1, outputTokens: 8192, estimated: false } }),
        said('m2', { kind: 'final-position' }),
        said('m3', { text: 'Yes.' }),
      ],
    }
    const [cut, none, answered] = await appSources.roomMessages('r1')
    expect(cut.notes).toEqual([{ kind: 'stopped', text: expect.stringContaining('8192 tokens') }])
    expect(none.notes).toEqual([{ kind: 'stopped', text: 'No text reply.' }])
    expect(answered.notes).toBeUndefined()
  })

  it('sets notes apart from speakers and says why a turn failed', async () => {
    const m = (id: string, over: object) => ({ type: 'message', message: { id, text: '', createdAt: 1, status: 'complete', kind: 'speech', ...over } })
    h.room = {
      room: { participants: [] },
      journal: [
        m('n', { kind: 'system', author: { kind: 'system' }, text: 'Stopped by user' }),
        m('f', { author: { kind: 'participant', participantId: 'p', name: 'Ada' }, status: 'failed', error: { code: 'x', message: 'No key' } }),
      ],
    }
    const [note, failed] = await appSources.roomMessages('r1')
    expect(note).toMatchObject({ role: 'system', text: 'Stopped by user' })
    expect(failed.notes).toEqual([{ kind: 'error', text: 'No key' }])
  })
})
