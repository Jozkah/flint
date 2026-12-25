// A chat at work says so while its reply has nothing to show yet.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import type { RemoteMessage, RemoteMethods, SessionStatus } from '@/lib/remote/protocol'
import { Shell } from '../shell/Shell'
import { handleEvent } from '../state/app'
import { addPending, live } from '../state/live'
import { primeRpc } from '../state/rpc'
import { SESSIONS_PARAMS } from '../state/sessions'
import { resetApp, useFixtures } from './helpers'

const T = { timeout: 3000 }
const question: RemoteMessage = { id: 'u1', role: 'user', text: 'Tell me a long story', createdAt: 1000 }
const answer: RemoteMessage = { id: 'a1', role: 'assistant', text: 'Once upon a time', createdAt: 2000 }

const sessions = (status: SessionStatus): RemoteMethods['sessions.list']['result'] => ({
  sessions: [{ id: 'c1', kind: 'chat', title: 'Story', status, updatedAt: 2000 }],
  total: 1,
})

async function open(status: SessionStatus, messages: RemoteMessage[]) {
  useFixtures({
    'sessions.list': sessions(status),
    'thread.messages': { messages, start: 0, total: messages.length },
    'stream.get': null,
    'approvals.list': { approvals: [] },
    'prompts.list': { prompts: [] },
  })
  resetApp({ name: 'chat', id: 'c1' })
  render(<Shell />)
  expect(await screen.findByText(messages[messages.length - 1].text, {}, T)).toBeInTheDocument()
}

const delta = (text: string) =>
  act(() => handleEvent({ type: 'stream.delta', kind: 'chat', id: 'c1', messageId: 'a2', offset: 0, text }))
const thinking = () => screen.queryByTestId('chat-thinking')

beforeEach(() => live.set({ streams: {}, pending: [], resolved: {} }))

describe('a chat at work without live text', () => {
  it('says it is thinking until the first words come', async () => {
    await open('running', [question])
    expect(await screen.findByTestId('chat-thinking', {}, T)).toHaveTextContent('Thinking…')
    delta('')
    expect(thinking()).toBeInTheDocument()
    expect(screen.queryByTestId('streaming-message')).toBeNull()
    delta('Once')
    expect(thinking()).toBeNull()
    expect(screen.getByTestId('streaming-message')).toHaveTextContent('Once')
  })

  it('says so below a message this phone just sent', async () => {
    await open('running', [question, answer])
    expect(thinking()).toBeNull()
    act(() => addPending({ clientId: 'x', kind: 'chat', id: 'c1', text: 'And then?' }))
    expect(thinking()).toBeInTheDocument()
  })

  it('keeps the end of the chat in view when it says so', async () => {
    await open('idle', [question])
    const scroller = screen.getByTestId('chat-scroll')
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000 })
    act(() => primeRpc('sessions.list', SESSIONS_PARAMS, sessions('running')))
    expect(thinking()).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(1000)
  })

  it('does not say so below a reply that is there, while the end of the run is on its way', async () => {
    await open('running', [question, answer])
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument(), T)
    expect(thinking()).toBeNull()
  })

  it.each(['idle', 'waiting'] as const)('does not say so in a chat that is %s', async (status) => {
    await open(status, [question])
    await new Promise((r) => setTimeout(r, 50))
    expect(thinking()).toBeNull()
  })
})
