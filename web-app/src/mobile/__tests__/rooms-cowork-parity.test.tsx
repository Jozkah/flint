// Rooms, approvals and campaigns on the phone, next to the desktop.
import { beforeEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Shell } from '../shell/Shell'
import { ApprovalCard } from '../ui/ApprovalCard'
import type { Route } from '../state/router'
import type { RemoteApproval } from '@/lib/remote/protocol'
import { handleEvent, openDrawer } from '../state/app'
import { live } from '../state/live'
import { headlineText, headlineOf, modelOf, needsYou } from '../state/campaigns'
import { resetApp, useFixtures } from './helpers'
import fx from './fixtures.json'

const T = { timeout: 3000 }
let client: ReturnType<typeof useFixtures>
const show = (route: Route) => {
  resetApp(route)
  render(<Shell />)
}
const params = (method: string) => client.rpc.mock.calls.filter(([m]) => m === method).map(([, p]) => p as Record<string, unknown>)
const approval = (over: Partial<RemoteApproval> = {}): RemoteApproval => ({
  requestId: 'q1', threadId: 'r1', toolName: 'bash', title: 'Ada wants to run a command', consequences: [], argumentsJson: '{}',
  scopes: [{ scope: 'once', label: 'Allow once', explanation: '', broader: false }], ...over,
})
const room = (roomStatus: string) => {
  const r = (fx.rpc['rooms.get'] as Record<string, Record<string, unknown>>)
  const base = 'id' in r ? (r as unknown as Record<string, unknown>) : Object.values(r)[0]
  return { ...base, id: 'r1', status: 'idle', roomStatus }
}

beforeEach(() => { client = useFixtures() })

describe('a room', () => {
  it('shows a request waiting in it', async () => {
    client = useFixtures({ 'rooms.get': room('running'), 'approvals.list': { approvals: [approval()] } })
    show({ name: 'room', id: 'r1' })
    expect(await screen.findByTestId('approval-card', {}, T)).toHaveTextContent('Ada wants to run a command')
  })

  it('takes the yes away when the room is paused while it asks', async () => {
    const answers: Record<string, unknown> = { 'rooms.get': room('running'), 'approvals.list': { approvals: [approval()] } }
    client = useFixtures(answers)
    show({ name: 'room', id: 'r1' })
    await screen.findByTestId('approval-allow', {}, T)
    const usual = client.rpc.getMockImplementation() as (m: string, p: unknown) => Promise<unknown>
    client.rpc.mockImplementation((async (m: string, p: unknown) =>
      m === 'approvals.list' ? { approvals: [approval({ scopes: [], denyLabel: 'Dismiss' })] } : usual(m, p)) as never)
    act(() => handleEvent({ type: 'run.finished', kind: 'room', id: 'r1' }))
    expect(await screen.findByRole('button', { name: 'Dismiss' }, T)).toBeInTheDocument()
    expect(screen.queryByTestId('approval-allow')).toBeNull()
  })

  it.each(['stopped', 'completed', 'failed'])('starts again when it is %s', async (status) => {
    client = useFixtures({ 'rooms.get': room(status), 'room.control': { ok: true } })
    show({ name: 'room', id: 'r1' })
    await screen.findByTestId('room-scroll', {}, T)
    openDrawer('right', 'discussion')
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }, T))
    await waitFor(() => expect(params('room.control')).toEqual([{ id: 'r1', action: 'start' }]), T)
  })

  it('does not put notes and failures in the moderator’s mouth', async () => {
    client = useFixtures({
      'rooms.get': room('stopped'),
      'thread.messages': { r1: { start: 0, total: 2, messages: [
        { id: 'n', role: 'system', text: 'Stopped by user', createdAt: 1 },
        { id: 'f', role: 'assistant', author: 'Ada', text: '', createdAt: 2, notes: [{ kind: 'error', text: 'No key' }] },
      ] } },
    })
    show({ name: 'room', id: 'r1' })
    const note = await screen.findByText('Stopped by user', {}, T)
    expect(note.closest('.rm')).toBeNull()
    expect(screen.getByText('No key')).toBeInTheDocument()
  })
})

describe('a Cowork session', () => {
  it('shows a request after the reply it stopped, not under an older one', async () => {
    const messages = [{ id: 'u1', role: 'user', text: 'First', createdAt: 1 }, { id: 'a1', role: 'assistant', text: 'Old reply', createdAt: 2 }]
    client = useFixtures({
      'thread.messages': { w1: { start: 0, total: 2, messages } },
      'approvals.list': { approvals: [approval({ threadId: 'w1' })] },
    })
    show({ name: 'cowork', id: 'w1' })
    await screen.findByText('Old reply', {}, T)
    act(() => live.set({ streams: { w1: { kind: 'cowork', messageId: 'a2', text: 'Working on it', reasoning: '', tools: [] } as never } }))
    const card = await screen.findByTestId('approval-card', {}, T)
    expect(screen.getByText('Working on it').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('an approval card', () => {
  beforeEach(() => resetApp({ name: 'home' }))
  const perms = { 'settings.get': { ...fx.rpc['settings.get'], remote: { ...(fx.rpc['settings.get'] as { remote?: object }).remote, allowApprovals: true } } }

  it('offers only a way out when nothing can be allowed', async () => {
    client = useFixtures(perms)
    render(<ApprovalCard a={approval({ scopes: [], denyLabel: 'Dismiss' })} />)
    expect(await screen.findByRole('button', { name: 'Dismiss' }, T)).toBeInTheDocument()
    expect(screen.queryByTestId('approval-allow')).toBeNull()
  })

  it('sends the folder question to the computer', async () => {
    render(<ApprovalCard a={approval({ scopes: [], denyLabel: 'Not now', onComputer: true })} />)
    expect(await screen.findByText('Answer this on the computer', {}, T)).toBeInTheDocument()
  })

  it('lets you pick how the tasks work', async () => {
    render(<ApprovalCard a={approval({ choice: { question: 'How should the tasks work?', options: [{ id: 'worktree', label: 'On their own' }, { id: 'ask', label: 'Ask me' }], defaultId: 'worktree' } })} />)
    expect(await screen.findByRole('radio', { name: /On their own/ }, T)).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: /Ask me/ }))
    expect(screen.getByRole('radio', { name: /Ask me/ })).toBeChecked()
    const slide = screen.getByTestId('approval-allow')
    fireEvent.keyDown(slide, { key: 'End' })
    fireEvent.keyDown(slide, { key: 'Enter' })
    await waitFor(() => expect(params('approvals.respond')).toEqual([{ requestId: 'q1', decision: 'allow', scope: 'once', choice: 'ask' }]), T)
  })
})

describe('the notifications page', () => {
  it('has no quick yes for a request whose card says more', async () => {
    client = useFixtures({ 'approvals.list': { approvals: [
      approval({ requestId: 'a', scopes: [], denyLabel: 'Dismiss' }),
      approval({ requestId: 'b', allowLabel: 'Write anyway' }),
      approval({ requestId: 'c', choice: { question: 'How?', options: [{ id: 'x', label: 'X' }], defaultId: 'x' } }),
      approval({ requestId: 'd' }),
    ] } })
    show({ name: 'notifications' })
    await screen.findByRole('button', { name: 'Dismiss' }, T)
    expect(screen.getAllByRole('button', { name: 'Allow once' })).toHaveLength(1)
  })
})

describe('a campaign', () => {
  const c = { id: 'c', title: 'C', status: 'reviewing', gate: { passed: false, skipped: false, command: 'yarn test' }, tasks: [{ id: 't', title: 'T', status: 'merged', dependsOn: [], attempt: 1, sessionId: null, detail: '', verdict: null, files: null }] } as never
  it('says when the final check failed, instead of ready', () => {
    expect(headlineText(headlineOf(modelOf(c)))).toBe('Final checks failed: the work is merged but not verified')
    const plan = { ...c, status: 'planned' as const }
    expect(headlineText(headlineOf(modelOf(plan)))).toBe('Waiting for your approval')
    expect(needsYou(plan)).toBe(true)
    expect(needsYou(c)).toBe(true)
  })
})
