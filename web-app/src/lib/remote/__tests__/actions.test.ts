import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dispatchRemoteRpc } from '../bridge'
import { createActionHandlers, type RemoteActions } from '../actions'
import { createIdempotencyCache } from '../idempotency'
import type { RemoteHandlers } from '../bridge'

const device = { id: 'd1', name: 'Pixel' }

function mockActions(over: Partial<RemoteActions> = {}): RemoteActions {
  return {
    chatExists: vi.fn((id: string) => id === 'c1'),
    chatBusy: vi.fn(() => false),
    createChat: vi.fn(async () => 'c-new'),
    setWebSearch: vi.fn(),
    setSessionWebSearch: vi.fn(),
    setChatReasoning: vi.fn(),
    setChatModel: vi.fn(),
    coworkExists: vi.fn((id: string) => id === 'w1'),
    coworkBusy: vi.fn(() => false),
    knownFolders: vi.fn(() => ['/home/jo/acme']),
    createCowork: vi.fn(() => 'w-new'),
    setCoworkMode: vi.fn(),
    setCoworkModel: vi.fn(),
    coworkAccess: vi.fn(() => 'managed-worktree' as const),
    setCoworkReviewOnly: vi.fn(async () => {}),
    open: vi.fn(),
    sendViaComposer: vi.fn(async () => true),
    enqueue: vi.fn(),
    stop: vi.fn(async () => true),
    stopAll: vi.fn(async () => 2),
    findApproval: vi.fn((rid: string) =>
      rid === 'ap1' ? { toolCallId: 'tc1', scopes: ['once', 'thread', 'always'] as ('once' | 'thread' | 'always')[] } : null
    ),
    resolveApproval: vi.fn(),
    chooseApproval: vi.fn(),
    permissions: vi.fn(async () => ({ approvals: true, alwaysAllow: false })),
    roomExists: vi.fn(async (id: string) => id === 'r1'),
    room: {
      send: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      pause: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      cancelTurn: vi.fn(async () => {}),
      selectNext: vi.fn(async () => {}),
      callVote: vi.fn(async () => {}),
      synthesize: vi.fn(async () => {}),
      requestFinalPositions: vi.fn(async () => {}),
    },
    setNotificationPrefs: vi.fn(),
    ...over,
  }
}

let a: RemoteActions
let handlers: RemoteHandlers
const call = (method: string, params: unknown, dev = device) =>
  dispatchRemoteRpc({ id: 'x', method, params, device: dev }, handlers)

function setup(over: Partial<RemoteActions> = {}) {
  a = mockActions(over)
  handlers = createActionHandlers(a, createIdempotencyCache()) as unknown as RemoteHandlers
}

describe('chat.send', () => {
  beforeEach(() => setup())

  it('starts a new chat through the desktop composer path, with its toggles', async () => {
    const r = await call('chat.send', {
      clientId: 'm-000001',
      text: '  Hello  ',
      new: true,
      model: { id: 'qwen', provider: 'llamacpp' },
      webSearch: false,
      reasoning: 'on',
    })
    expect(r).toEqual({ result: { kind: 'chat', id: 'c-new', delivery: 'sent' } })
    expect(a.setWebSearch).not.toHaveBeenCalled()
    expect(a.setChatReasoning).not.toHaveBeenCalled()
    expect(a.createChat).toHaveBeenCalledWith({
      text: 'Hello',
      model: { id: 'qwen', provider: 'llamacpp' },
      webSearch: false,
      reasoning: 'on',
    })
  })

  it('switches web search for one conversation, never for the whole computer', async () => {
    await call('chat.send', { clientId: 'm-000091', id: 'c1', text: 'Next', webSearch: true })
    expect(a.setSessionWebSearch).toHaveBeenCalledWith('chat', 'c1', true)
    await call('settings.set', { scope: 'chat', id: 'c1', webSearch: false })
    expect(a.setSessionWebSearch).toHaveBeenLastCalledWith('chat', 'c1', false)
    await call('settings.set', { scope: 'cowork', id: 'w1', webSearch: true })
    expect(a.setSessionWebSearch).toHaveBeenLastCalledWith('cowork', 'w1', true)
    await call('cowork.send', { clientId: 'm-000092', new: true, text: 'Go', webSearch: false })
    expect(a.setSessionWebSearch).toHaveBeenLastCalledWith('cowork', 'w-new', false)
    expect(a.setWebSearch).not.toHaveBeenCalled()
  })

  it('sends into an idle chat through its own composer, after opening it', async () => {
    const r = await call('chat.send', { clientId: 'm-000002', id: 'c1', text: 'Next' })
    expect(r).toEqual({ result: { kind: 'chat', id: 'c1', delivery: 'sent' } })
    expect(a.open).toHaveBeenCalledWith('chat', 'c1')
    expect(a.sendViaComposer).toHaveBeenCalledWith('chat', 'c1', 'Next')
    expect(a.enqueue).not.toHaveBeenCalled()
  })

  it('queues while a run is going, or steers when asked, as the desktop composer does', async () => {
    setup({ chatBusy: vi.fn(() => true) })
    expect(await call('chat.send', { clientId: 'm-000003', id: 'c1', text: 'later' })).toMatchObject({
      result: { delivery: 'queued' },
    })
    expect(a.enqueue).toHaveBeenCalledWith('c1', 'later', false)
    expect(await call('chat.send', { clientId: 'm-000004', id: 'c1', text: 'now', steer: true })).toMatchObject({
      result: { delivery: 'steered' },
    })
    expect(a.enqueue).toHaveBeenLastCalledWith('c1', 'now', true)
    expect(a.sendViaComposer).not.toHaveBeenCalled()
  })

  it('a retry with the same clientId is answered, not sent again', async () => {
    const p = { clientId: 'm-retry1', id: 'c1', text: 'once' }
    const [first, second] = await Promise.all([call('chat.send', p), call('chat.send', p)])
    expect(first).toEqual({ result: { kind: 'chat', id: 'c1', delivery: 'sent' } })
    expect(second).toEqual({ result: { kind: 'chat', id: 'c1', delivery: 'sent', duplicate: true } })
    expect(await call('chat.send', p)).toMatchObject({ result: { duplicate: true } })
    expect(a.sendViaComposer).toHaveBeenCalledTimes(1)
    // Another phone's id is its own.
    await call('chat.send', p, { id: 'd2', name: 'iPad' })
    expect(a.sendViaComposer).toHaveBeenCalledTimes(2)
  })

  it('a send that failed may be tried again under the same id', async () => {
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    setup({ sendViaComposer: send })
    const p = { clientId: 'm-fail01', id: 'c1', text: 'x' }
    expect(await call('chat.send', p)).toMatchObject({ error: { code: 'unavailable' } })
    expect(await call('chat.send', p)).toEqual({ result: { kind: 'chat', id: 'c1', delivery: 'sent' } })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('serves one conversation at a time: the window shows only one', async () => {
    let mounted = () => {}
    const log: string[] = []
    setup({
      chatExists: vi.fn(() => true),
      open: vi.fn((_, id) => void log.push(`open ${id}`)),
      sendViaComposer: vi.fn(async (_, id) => {
        if (id === 'c1') await new Promise<void>((r) => (mounted = r))
        log.push(`sent ${id}`)
        return true
      }),
    })
    const first = call('chat.send', { clientId: 'm-turn01', id: 'c1', text: 'one' })
    const second = call('chat.send', { clientId: 'm-turn02', id: 'c2', text: 'two' })
    await vi.waitFor(() => expect(log).toEqual(['open c1']))
    mounted()
    await Promise.all([first, second])
    expect(log).toEqual(['open c1', 'sent c1', 'open c2', 'sent c2'])
  })

  it('queues the second of two messages sent to an idle chat at once', async () => {
    let busy = false
    setup({
      chatBusy: vi.fn(() => busy),
      sendViaComposer: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 1))
        return (busy = true)
      }),
    })
    const both = await Promise.all([
      call('chat.send', { clientId: 'm-race01', id: 'c1', text: 'one' }),
      call('chat.send', { clientId: 'm-race02', id: 'c1', text: 'two' }),
    ])
    expect(both).toMatchObject([{ result: { delivery: 'sent' } }, { result: { delivery: 'queued' } }])
    expect(a.sendViaComposer).toHaveBeenCalledTimes(1)
    expect(a.enqueue).toHaveBeenCalledExactlyOnceWith('c1', 'two', false)
  })

  it('refuses a missing clientId, empty text and an unknown chat', async () => {
    expect(await call('chat.send', { text: 'x', new: true })).toMatchObject({ error: { code: 'bad_params' } })
    expect(await call('chat.send', { clientId: 'm-000005', text: '   ', new: true })).toMatchObject({ error: { code: 'bad_params' } })
    expect(await call('chat.send', { clientId: 'm-000006', id: 'nope', text: 'x' })).toMatchObject({ error: { code: 'not_found' } })
  })
})

describe('cowork.send', () => {
  beforeEach(() => setup())

  it('creates a session in a known folder with its mode, then sends', async () => {
    const r = await call('cowork.send', { clientId: 'm-cw0001', text: 'Fix it', new: true, folder: '/home/jo/acme', mode: 'review' })
    expect(r).toEqual({ result: { kind: 'cowork', id: 'w-new', delivery: 'sent' } })
    expect(a.createCowork).toHaveBeenCalledWith({ folder: '/home/jo/acme', mode: 'review', model: undefined })
    expect(a.sendViaComposer).toHaveBeenCalledWith('cowork', 'w-new', 'Fix it')
  })

  // Opening a session drops the ones that are still empty.
  it('sends to each of two sessions started at once before the next one is made', async () => {
    const steps: string[] = []
    let n = 0
    vi.mocked(a.createCowork).mockImplementation(() => (steps.push('make'), `w-${++n}`))
    vi.mocked(a.sendViaComposer).mockImplementation(async (_, id) => (steps.push(`send ${id}`), true))
    const sent = await Promise.all(
      ['Fix it', 'Test it'].map((text, i) => call('cowork.send', { clientId: `m-cw001${i}`, text, new: true }))
    )
    expect(sent.map((r) => (r as { result: { id: string } }).result.id)).toEqual(['w-1', 'w-2'])
    expect(steps).toEqual(['make', 'send w-1', 'make', 'send w-2'])
  })

  it('keeps folders and write access to the computer', async () => {
    expect(await call('cowork.send', { clientId: 'm-cw0002', text: 'x', new: true, folder: '/etc' })).toMatchObject({
      error: { code: 'bad_params' },
    })
    expect(await call('cowork.send', { clientId: 'm-cw0003', text: 'x', new: true, access: 'edit-folder' })).toMatchObject({
      error: { code: 'desktop_only' },
    })
    expect(a.createCowork).not.toHaveBeenCalled()
  })

  it('queues into a running session', async () => {
    setup({ coworkBusy: vi.fn(() => true) })
    expect(await call('cowork.send', { clientId: 'm-cw0004', id: 'w1', text: 'also this' })).toMatchObject({
      result: { delivery: 'queued' },
    })
    expect(a.enqueue).toHaveBeenCalledWith('w1', 'also this', false)
  })
})

describe('run.stop', () => {
  beforeEach(() => setup())
  it('stops one run, or all activity', async () => {
    expect(await call('run.stop', { kind: 'cowork', id: 'w1' })).toEqual({ result: { stopped: 1 } })
    expect(a.stop).toHaveBeenCalledWith('cowork', 'w1')
    expect(await call('run.stop', { all: true })).toEqual({ result: { stopped: 2 } })
    expect(await call('run.stop', { kind: 'bogus', id: 'x' })).toMatchObject({ error: { code: 'bad_params' } })
  })
})

describe('approvals.respond', () => {
  beforeEach(() => setup())

  it('resolves the desktop’s own prompt with the card’s scope', async () => {
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'allow', scope: 'thread' })).toEqual({
      result: { status: 'answered' },
    })
    expect(a.resolveApproval).toHaveBeenCalledWith('tc1', 'ap1', 'allow-thread')
    await call('approvals.respond', { requestId: 'ap1', decision: 'deny' })
    expect(a.resolveApproval).toHaveBeenLastCalledWith('tc1', 'ap1', 'deny')
  })

  it('says gone when it was answered elsewhere', async () => {
    expect(await call('approvals.respond', { requestId: 'old', decision: 'allow' })).toEqual({ result: { status: 'gone' } })
    setup({ findApproval: vi.fn(() => ({ toolCallId: 'tc1', scopes: ['once' as const], choices: ['worktree', 'ask'] })) })
    await call('approvals.respond', { requestId: 'ap1', decision: 'allow', choice: 'ask' })
    expect(a.chooseApproval).toHaveBeenCalledWith('tc1', 'ap1', 'ask')
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'allow', choice: 'root' })).toMatchObject({ error: { code: 'bad_params' } })
    setup({ findApproval: vi.fn(() => ({ toolCallId: 'tc1', scopes: [] })) })
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'allow' })).toMatchObject({ error: { code: 'bad_params' } })
    expect(a.resolveApproval).not.toHaveBeenCalled()
    expect(a.resolveApproval).not.toHaveBeenCalled()
  })

  it('fails closed when the permissions lookup returns nothing', async () => {
    setup({ permissions: vi.fn(async () => null) })
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'deny' })).toMatchObject({ error: { code: 'forbidden' } })
    expect(a.resolveApproval).not.toHaveBeenCalled()
  })

  it('checks the phone permissions again, and the scopes offered', async () => {
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'allow', scope: 'always' })).toMatchObject({
      error: { code: 'forbidden' },
    })
    setup({ permissions: vi.fn(async () => ({ approvals: false, alwaysAllow: false })) })
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'deny' })).toMatchObject({ error: { code: 'forbidden' } })
    setup({
      permissions: vi.fn(async () => ({ approvals: true, alwaysAllow: true })),
      findApproval: vi.fn(() => ({ toolCallId: 'tc1', scopes: ['once'] as ('once' | 'thread' | 'always')[] })),
    })
    expect(await call('approvals.respond', { requestId: 'ap1', decision: 'allow', scope: 'always' })).toMatchObject({
      error: { code: 'bad_params' },
    })
    expect(a.resolveApproval).not.toHaveBeenCalled()
  })
})

describe('rooms', () => {
  beforeEach(() => setup())

  it('room.send addresses everyone, the moderator or a participant', async () => {
    await call('room.send', { clientId: 'm-rm0001', id: 'r1', text: 'Hi all' })
    expect(a.room.send).toHaveBeenLastCalledWith('r1', 'Hi all', { kind: 'room' })
    await call('room.send', { clientId: 'm-rm0002', id: 'r1', text: 'You', to: 'p2' })
    expect(a.room.send).toHaveBeenLastCalledWith('r1', 'You', { kind: 'participant', participantId: 'p2' })
    await call('room.send', { clientId: 'm-rm0003', id: 'r1', text: 'Mod', to: 'moderator' })
    expect(a.room.send).toHaveBeenLastCalledWith('r1', 'Mod', { kind: 'moderator' })
    expect(a.open).toHaveBeenCalledWith('room', 'r1')
    expect(await call('room.send', { clientId: 'm-rm0004', id: 'nope', text: 'x' })).toMatchObject({ error: { code: 'not_found' } })
  })

  it('room.control calls the room controller', async () => {
    await call('room.control', { id: 'r1', action: 'pause' })
    expect(a.room.pause).toHaveBeenCalledWith('r1')
    await call('room.control', { id: 'r1', action: 'next', participantId: 'p3' })
    expect(a.room.selectNext).toHaveBeenCalledWith('r1', 'p3')
    await call('room.control', { id: 'r1', action: 'vote', proposal: ' Ship it ' })
    expect(a.room.callVote).toHaveBeenCalledWith('r1', 'Ship it')
    await call('room.control', { id: 'r1', action: 'synthesize' })
    expect(a.room.synthesize).toHaveBeenCalled()
    expect(await call('room.control', { id: 'r1', action: 'explode' })).toMatchObject({ error: { code: 'bad_params' } })
  })
})

describe('settings.set', () => {
  beforeEach(() => setup())

  it('changes what has a plain desktop setter', async () => {
    expect(await call('settings.set', { key: 'webSearch', value: true })).toEqual({ result: { ok: true } })
    expect(a.setWebSearch).toHaveBeenCalledWith(true)
    const prefs = { approvals: true, runFinished: false, roomTurns: true, errors: true }
    await call('settings.set', { key: 'notifications', value: prefs })
    expect(a.setNotificationPrefs).toHaveBeenCalledWith('d1', prefs)
    await call('settings.set', { scope: 'cowork', id: 'w1', mode: 'auto' })
    expect(a.setCoworkMode).toHaveBeenCalledWith('w1', 'auto')
    await call('settings.set', { scope: 'chat', id: 'c1', reasoning: 'off' })
    expect(a.setChatReasoning).toHaveBeenCalledWith('c1', 'off')
  })

  it('never sets bypass from a phone, and auto only when it may approve', async () => {
    expect(await call('settings.set', { scope: 'cowork', id: 'w1', mode: 'bypass' })).toMatchObject({
      error: { code: 'desktop_only' },
    })
    expect(
      await call('cowork.send', { clientId: 'm-cw0009', text: 'x', new: true, mode: 'bypass' })
    ).toMatchObject({ error: { code: 'desktop_only' } })
    vi.mocked(a.permissions).mockResolvedValue({ approvals: false, alwaysAllow: false })
    expect(await call('settings.set', { scope: 'cowork', id: 'w1', mode: 'auto' })).toMatchObject({
      error: { code: 'forbidden' },
    })
    expect(a.setCoworkMode).not.toHaveBeenCalled()
    expect(a.createCowork).not.toHaveBeenCalled()
  })

  it('narrows access to review-only, never widens it', async () => {
    await call('settings.set', { scope: 'cowork', id: 'w1', access: 'review-only' })
    expect(a.setCoworkReviewOnly).toHaveBeenCalledWith('w1')
    expect(await call('settings.set', { scope: 'cowork', id: 'w1', access: 'edit-folder' })).toMatchObject({
      error: { code: 'desktop_only' },
    })
  })

  it('leaves everything else on the computer', async () => {
    expect(await call('settings.set', { key: 'remote.allowApprovals', value: true })).toMatchObject({
      error: { code: 'desktop_only' },
    })
    expect(await call('settings.set', { key: 'proxy.enabled', value: true })).toMatchObject({
      error: { code: 'desktop_only' },
    })
  })
})

describe('cowork.send resume', () => {
  it('keeps what an interrupted turn finished before carrying on', async () => {
    const recoverInterrupted = vi.fn()
    setup({ recoverInterrupted })
    await call('cowork.send', { clientId: 'm-res001', id: 'w1', text: 'Continue.', resume: true })
    expect(recoverInterrupted).toHaveBeenCalledWith('w1')
    expect(a.sendViaComposer).toHaveBeenCalledWith('cowork', 'w1', 'Continue.')
  })

  it('leaves a running session alone: the message is queued', async () => {
    const recoverInterrupted = vi.fn()
    setup({ recoverInterrupted, coworkBusy: vi.fn(() => true) })
    expect(await call('cowork.send', { clientId: 'm-res002', id: 'w1', text: 'Continue.', resume: true })).toMatchObject({
      result: { delivery: 'queued' },
    })
    expect(recoverInterrupted).not.toHaveBeenCalled()
  })
})

describe('chat.regenerate and chat.edit', () => {
  it('go through the mounted chat, once it is open', async () => {
    const chatAct = vi.fn(async () => true)
    setup({ chatAct })
    expect(await call('chat.regenerate', { id: 'c1', messageId: 'm2' })).toEqual({ result: { ok: true } })
    expect(a.open).toHaveBeenCalledWith('chat', 'c1')
    expect(chatAct).toHaveBeenLastCalledWith('c1', { type: 'regenerate', messageId: 'm2' })
    expect(await call('chat.edit', { id: 'c1', messageId: 'm1', text: '  New question  ' })).toEqual({ result: { ok: true } })
    expect(chatAct).toHaveBeenLastCalledWith('c1', { type: 'edit', messageId: 'm1', text: 'New question' })
  })

  it('wait for a reply in flight to finish, and need a real chat and real text', async () => {
    const chatAct = vi.fn(async () => true)
    setup({ chatAct, chatBusy: vi.fn(() => true) })
    expect(await call('chat.regenerate', { id: 'c1' })).toMatchObject({ error: { code: 'busy' } })
    setup({ chatAct })
    expect(await call('chat.regenerate', { id: 'nope' })).toMatchObject({ error: { code: 'not_found' } })
    expect(await call('chat.edit', { id: 'c1', messageId: 'm1', text: '   ' })).toMatchObject({ error: { code: 'bad_params' } })
    expect(await call('chat.edit', { id: 'c1', text: 'x' })).toMatchObject({ error: { code: 'bad_params' } })
    expect(chatAct).not.toHaveBeenCalled()
  })

  it('say so when the window did not open the chat in time', async () => {
    setup({ chatAct: vi.fn(async () => false) })
    expect(await call('chat.regenerate', { id: 'c1' })).toMatchObject({ error: { code: 'unavailable' } })
  })
})
