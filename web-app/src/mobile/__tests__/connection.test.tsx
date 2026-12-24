// The connection to the computer goes away: what the page says, what happens
// to messages sent meanwhile, and what is read again when it is back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { RemoteCallError } from '../api/client'
import type { EventSocket } from '../api/events'
import { Shell } from '../shell/Shell'
import { app, installRuntime, sendMessage } from '../state/app'
import { addFiles, attachments } from '../state/attachments'
import { live, pendingFor, prunePending } from '../state/live'
import { startKeeping } from '../state/keep'
import { invalidate, primeRpc, reconnected, refresh } from '../state/rpc'
import { fakeClient, resetApp, useFixtures } from './helpers'

const T = { timeout: 5000 }
const lost = () => new RemoteCallError('network', "Can't reach your computer")
const conn = (c: 'connected' | 'connecting' | 'offline') => act(() => app.set({ conn: c }))
const pending = () => live.get().pending

/** A client whose sends fail while `down`. */
function flaky() {
  const state = { down: true }
  const client = useFixtures()
  const answer = client.rpc.getMockImplementation()!
  client.rpc.mockImplementation(async (method, params) => {
    if (!/\.send$/.test(method)) return answer(method, params)
    if (state.down) throw lost()
    return { kind: method.split('.')[0], id: params?.id ?? 'c1', delivery: 'sent' }
  })
  const sends = () => client.rpc.mock.calls.filter(([m]) => /\.send$/.test(m)).map(([, p]) => p as unknown as { clientId: string; text: string; steer?: boolean; attachments?: string[] })
  return { state, client, sends }
}

let stop: () => void
beforeEach(() => {
  localStorage.clear()
  live.reset()
  attachments.reset()
  resetApp({ name: 'chat', id: 'c1' })
  stop = startKeeping()
})
afterEach(() => {
  stop()
  vi.useRealTimers()
})

describe('the strip', () => {
  it('says the computer cannot be reached, but not for a blink', async () => {
    useFixtures()
    const kick = vi.fn()
    render(<Shell />)
    installRuntime({ client: fakeClient(), socket: { kick, follow: () => () => {} } as unknown as EventSocket })
    vi.useFakeTimers()
    conn('offline')
    act(() => vi.advanceTimersByTime(500))
    expect(screen.queryByTestId('lost')).toBeNull()
    act(() => vi.advanceTimersByTime(2500))
    expect(screen.getByTestId('lost')).toHaveTextContent("Can't reach your computer")
    // Trying again is not being back.
    conn('connecting')
    expect(screen.getByTestId('lost')).toBeInTheDocument()
    fireEvent.click(within(screen.getByTestId('lost')).getByRole('button', { name: 'Retry' }))
    expect(kick).toHaveBeenCalled()
    conn('connected')
    expect(screen.queryByTestId('lost')).toBeNull()
  })

  it('says so when it is this device that has no network', () => {
    useFixtures()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      render(<Shell />)
      vi.useFakeTimers()
      conn('offline')
      act(() => vi.advanceTimersByTime(3000))
      expect(screen.getByTestId('lost')).toHaveTextContent('This device is offline')
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('a message sent without a connection', () => {
  it('leaves the box at once, waits, and goes out once when the connection is back', async () => {
    const { state, sends } = flaky()
    render(<Shell />)
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', {}, T)
    conn('offline')
    fireEvent.change(box, { target: { value: 'Are you there?' } })
    fireEvent.click(screen.getByRole('button', { name: /^(Send|Queue) Message$/ }))
    // Not held back until the computer answers.
    await waitFor(() => expect(box.value).toBe(''))
    const bubble = await screen.findByTestId('pending-send')
    await waitFor(() => expect(bubble).toHaveTextContent('Waiting for the connection'))
    state.down = false
    conn('connected')
    await waitFor(() => expect(pending()[0].status).toBe('sent'), T)
    const ids = new Set(sends().map((s) => s.clientId))
    expect(ids.size).toBe(1)
  })

  it('does not hold up a second message, and both keep their order', async () => {
    const { state, sends } = flaky()
    conn('offline')
    void sendMessage('chat.send', { id: 'c1', text: 'first' })
    void sendMessage('chat.send', { id: 'c1', text: 'second' })
    await waitFor(() => expect(pending().map((p) => p.status)).toEqual(['waiting', 'waiting']))
    state.down = false
    const before = sends().length
    conn('connected')
    await waitFor(() => expect(pending().map((p) => p.status)).toEqual(['sent', 'sent']), T)
    expect(sends().slice(before).map((s) => s.text)).toEqual(['first', 'second'])
  })

  it('can be taken back while it waits', async () => {
    const { state, sends } = flaky()
    render(<Shell />)
    conn('offline')
    act(() => void sendMessage('chat.send', { id: 'c1', text: 'Never mind' }))
    const bubble = await screen.findByTestId('pending-send', {}, T)
    fireEvent.click(await within(bubble).findByRole('button', { name: 'Discard' }))
    expect(pending()).toEqual([])
    const before = sends().length
    state.down = false
    conn('connected')
    await new Promise((r) => setTimeout(r, 50))
    expect(sends()).toHaveLength(before)
  })

  it('never goes out by itself long after it was written', async () => {
    const { state, sends } = flaky()
    vi.useFakeTimers()
    conn('offline')
    void sendMessage('chat.send', { id: 'c1', text: 'Old news' })
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(pending()[0].status).toBe('failed')
    const before = sends().length
    state.down = false
    conn('connected')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sends()).toHaveLength(before)
  })

  it('is still there after a reload, not sent, and Retry sends all of it', async () => {
    const { state, sends } = flaky()
    conn('offline')
    void sendMessage('chat.send', { id: 'c1', text: 'Use the other file', steer: true })
    await waitFor(() => expect(pending()[0].status).toBe('waiting'))
    const { clientId } = pending()[0]
    // The page is loaded again: what it was doing ends, what it stored stays.
    const stored = Object.entries(localStorage)
    stop()
    live.reset()
    conn('connected')
    await new Promise((r) => setTimeout(r, 20))
    conn('offline')
    stored.forEach(([k, v]) => localStorage.setItem(k, v as string))
    cleanup()
    stop = startKeeping()
    render(<Shell />)
    const bubble = await screen.findByTestId('pending-send', {}, T)
    expect(bubble).toHaveTextContent('Not sent')
    state.down = false
    conn('connected')
    const before = sends().length
    await new Promise((r) => setTimeout(r, 50))
    expect(sends()).toHaveLength(before)
    fireEvent.click(within(bubble).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(sends().at(-1)).toMatchObject({ clientId, text: 'Use the other file', steer: true }), T)
    // Taken by the computer: nothing is left on the device.
    await waitFor(() => expect(JSON.stringify({ ...localStorage })).not.toContain('Use the other file'))
  })

  it('keeps its files for Retry', async () => {
    const { client, sends } = flaky()
    ;(client as unknown as { upload: unknown }).upload = vi.fn(async (f: File) => ({ uploadId: 'u1', name: f.name, size: 2, mime: 'text/plain' }))
    await addFiles('chat:c1', [new File(['hi'], 'plan.txt', { type: 'text/plain' })])
    conn('offline')
    void sendMessage('chat.send', { id: 'c1', text: 'See this' })
    render(<Shell />)
    const bubble = await screen.findByTestId('pending-send', {}, T)
    expect(bubble).toHaveTextContent('plan.txt')
    expect(attachments.get().by['chat:c1']).toBeUndefined()
    await waitFor(() => expect(sends()[0].attachments).toEqual(['u1']))
  })

  it('does not wait out a request that died with the old connection', async () => {
    const client = useFixtures()
    let calls = 0
    client.rpc.mockImplementation(async (method: string) => {
      if (method !== 'chat.send') return {}
      // The first request hangs, as one does when its connection is gone.
      return ++calls === 1 ? new Promise(() => {}) : { kind: 'chat', id: 'c1', delivery: 'sent' }
    })
    void sendMessage('chat.send', { id: 'c1', text: 'Hello' })
    await waitFor(() => expect(calls).toBe(1))
    conn('offline')
    conn('connected')
    await waitFor(() => expect(pending()[0].status).toBe('sent'), T)
  })

  it('has the connection checked, and says it waits as soon as that is known to be gone', async () => {
    const client = useFixtures()
    const kick = vi.fn()
    client.rpc.mockImplementation((async () => new Promise(() => {})) as never)
    installRuntime({ client, socket: { kick, follow: () => () => {} } as unknown as EventSocket })
    void sendMessage('chat.send', { id: 'c1', text: 'Hello' })
    await waitFor(() => expect(kick).toHaveBeenCalled())
    expect(pending()[0].status).toBe('sending')
    // The request itself still hangs.
    conn('offline')
    expect(pending()[0].status).toBe('waiting')
  })

  it('a second press on the start page does not start a second conversation', async () => {
    const { state, sends } = flaky()
    expect(await sendMessage('chat.send', { new: true, text: 'Start' }, { retryDelayMs: 1 })).toBeUndefined()
    state.down = false
    await sendMessage('chat.send', { new: true, text: 'Start' }, { retryDelayMs: 1 })
    expect(new Set(sends().map((s) => s.clientId)).size).toBe(1)
    await sendMessage('chat.send', { new: true, text: 'Start' }, { retryDelayMs: 1 })
    expect(new Set(sends().map((s) => s.clientId)).size).toBe(2)
  })
})

describe('the same words twice', () => {
  const said = (id: string, at = Date.now()) => ({ id, role: 'user' as const, text: 'continue', createdAt: at })

  it('are two messages: an earlier one does not swallow the one that waits', async () => {
    const { state, sends } = flaky()
    primeRpc('thread.messages', { id: 'c1', kind: 'chat', limit: 40 }, { messages: [said('u1')], start: 0, total: 1 } as never)
    conn('offline')
    void sendMessage('chat.send', { id: 'c1', text: 'continue' })
    void sendMessage('chat.send', { id: 'c1', text: 'continue' })
    prunePending('c1', [said('u1')])
    expect(pendingFor(pending(), 'c1', [said('u1')])).toHaveLength(2)
    // The first one had arrived after all; the second had not.
    prunePending('c1', [said('u1'), said('u2')])
    prunePending('c1', [said('u1'), said('u2')])
    expect(pending()).toHaveLength(1)
    const before = sends().length
    state.down = false
    conn('connected')
    await waitFor(() => expect(pending()[0].status).toBe('sent'), T)
    expect(sends().length - before).toBeGreaterThan(0)
  })
})

describe('a room', () => {
  it('lets go of a message once it stands in the room', async () => {
    const at = Date.now()
    useFixtures({
      'room.send': { kind: 'room', id: 'r1', delivery: 'sent' },
      'thread.messages': { messages: [{ id: 'm1', role: 'user', text: 'Your views?', createdAt: at }], start: 0, total: 1 },
    })
    resetApp({ name: 'room', id: 'r1' })
    await sendMessage('room.send', { id: 'r1', text: 'Your views?', to: null })
    expect(pending()).toHaveLength(1)
    render(<Shell />)
    // Else it is back at the bottom once the page of messages has moved on.
    await waitFor(() => expect(pending()).toEqual([]), T)
  })
})

describe('a message the computer refused', () => {
  it('can be put back in the box to change it', async () => {
    const client = useFixtures()
    const answer = client.rpc.getMockImplementation()!
    client.rpc.mockImplementation(async (method, params) => {
      if (method === 'chat.send') throw new RemoteCallError('bad_params', 'Too long')
      return answer(method, params)
    })
    render(<Shell />)
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', {}, T)
    fireEvent.change(box, { target: { value: 'A very long one' } })
    fireEvent.click(screen.getByRole('button', { name: /^(Send|Queue) Message$/ }))
    const bubble = await screen.findByTestId('pending-send')
    fireEvent.click(await within(bubble).findByRole('button', { name: 'Edit' }))
    await waitFor(() => expect(box.value.trim()).toBe('A very long one'))
    expect(pending()).toEqual([])
  })
})

describe('what is read again', () => {
  it('a change that arrives during a read is not lost', async () => {
    const client = useFixtures()
    let answer!: (v: unknown) => void
    let calls = 0
    client.rpc.mockImplementation((async () => {
      calls++
      return new Promise((r) => (answer = r))
    }) as never)
    const { useRpc } = await import('../state/rpc')
    const Probe = () => <p>{JSON.stringify(useRpc('status', {}).data ?? null)}</p>
    render(<Probe />)
    await waitFor(() => expect(calls).toBe(1))
    act(() => invalidate(['status']))
    await act(async () => answer({ n: 1 }))
    await waitFor(() => expect(calls).toBe(2))
    await act(async () => answer({ n: 2 }))
    expect(await screen.findByText('{"n":2}')).toBeInTheDocument()
  })

  it('a read stuck on the old connection is replaced when a new one is up', async () => {
    const client = useFixtures()
    let calls = 0
    let late!: (v: unknown) => void
    client.rpc.mockImplementation((async () => (++calls === 1 ? new Promise((r) => (late = r)) : { n: 'new' })) as never)
    const { useRpc } = await import('../state/rpc')
    const Probe = () => <p>{JSON.stringify(useRpc('status', {}).data ?? null)}</p>
    render(<Probe />)
    await waitFor(() => expect(calls).toBe(1))
    act(() => reconnected())
    expect(await screen.findByText('{"n":"new"}')).toBeInTheDocument()
    // The old answer arrives after all: it must not replace the newer one.
    await act(async () => late({ n: 'old' }))
    expect(screen.getByText('{"n":"new"}')).toBeInTheDocument()
    await refresh([])
  })
})

describe('a reply being written', () => {
  it('goes on showing when the chat is read again and its half-saved copy comes back', async () => {
    const half = { id: 'a9', role: 'assistant' as const, text: 'Once upon', createdAt: Date.now() }
    const snap = { kind: 'chat', id: 'c1', messageId: 'a9', text: 'Once upon a time there was', reasoning: '', tools: [] }
    useFixtures({ 'thread.messages': { messages: [half], start: 0, total: 1 }, 'stream.get': snap })
    render(<Shell />)
    expect(await screen.findByTestId('streaming-message', {}, T)).toHaveTextContent('Once upon a time there was')
    expect(screen.queryByText('Once upon')).toBeNull()
    // It ended: the stored one is the whole reply now.
    act(() => live.set((s) => ({ streams: { c1: { ...s.streams.c1, done: true } } })))
    expect(screen.queryByTestId('streaming-message')).toBeNull()
    expect(screen.getByText('Once upon')).toBeInTheDocument()
  })
})

describe('files', () => {
  it('an upload waits for the connection instead of failing', async () => {
    const { RemoteClient } = await import('../api/client')
    const { memoryPairingStore } = await import('../api/storage')
    let down = false
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 })
    const fetchImpl = vi.fn(async (url: string) => {
      if (down) throw new TypeError('Failed to fetch')
      if (url.endsWith('/upload')) {
        down = true
        return json({ uploadId: 'u1', chunkSize: 65536 })
      }
      return json(url.includes('/finish') ? { uploadId: 'u1', name: 'f.txt', size: 10, mime: 'text/plain' } : { received: 10 })
    })
    const c = new RemoteClient({ store: memoryPairingStore({ token: 't', deviceId: 'd', deviceName: 'P', pairedAt: 1 }), fetchImpl: fetchImpl as never })
    let waits = 0
    const info = await c.upload(new File([new Uint8Array(10)], 'f.txt'), undefined, async () => {
      if (++waits === 5) down = false
    })
    expect(info.uploadId).toBe('u1')
  })
})
