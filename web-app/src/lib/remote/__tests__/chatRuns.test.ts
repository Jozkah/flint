// A chat is at work on the remote exactly when the desktop shows it at work:
// while its reply is written, and while the reply's tools run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/hooks/useServiceHub', () => ({ getServiceHub: () => ({}) }))

import { useAppState } from '@/hooks/useAppState'
import { useMessages } from '@/hooks/useMessages'
import { useThreads } from '@/hooks/useThreads'
import { useChatSessions } from '@/stores/chat-session-store'
import { appActions } from '../appActions'
import { registerComposer, resetComposers } from '../composer'
import { startRemoteEventForwarding } from '../events'
import { startPushForwarding } from '../push'
import { appSources } from '../sources'

const chat = (status: string) =>
  useChatSessions.setState({
    sessions: { c1: { status, isStreaming: status === 'submitted' || status === 'streaming', chat: { messages: [] } } },
  } as never)
const tools = (on: boolean) => useAppState.getState().setThreadBusy('c1', on)

beforeEach(() => {
  vi.useFakeTimers()
  useAppState.setState({ busyThreads: {} })
  useThreads.setState({ threads: { c1: { id: 'c1', title: 'Lighthouses' } } } as never)
  chat('ready')
})
afterEach(() => {
  vi.useRealTimers()
  resetComposers()
})

describe('a chat whose reply is being written', () => {
  it.each(['submitted', 'streaming'])('is running while %s', (status) => {
    chat(status)
    expect([...appSources.running().chat]).toEqual(['c1'])
    expect(appActions(vi.fn()).chatBusy('c1')).toBe(true)
  })

  it('is running while its tools run, and not once it is done', () => {
    tools(true)
    expect([...appSources.running().chat]).toEqual(['c1'])
    tools(false)
    expect([...appSources.running().chat]).toEqual([])
    expect(appActions(vi.fn()).chatBusy('c1')).toBe(false)
  })

  it('stops when asked to', async () => {
    const stop = vi.fn()
    registerComposer('chat', 'c1', { send: vi.fn(), stop })
    chat('streaming')
    expect(await appActions(vi.fn()).stop('chat', 'c1')).toBe(true)
    expect(stop).toHaveBeenCalledOnce()
  })
})

describe('a question asked on the computer', () => {
  const say = (...messages: { id: string; role: string }[]) =>
    useMessages.setState({ messages: { c1: messages } } as never)
  const told = (emit: ReturnType<typeof vi.fn>) =>
    emit.mock.calls.filter(([e]) => e.type === 'thread.updated').map(([e, topic]) => [e.kind, e.id, topic])

  it('reaches a phone at once, not with the finished reply', () => {
    say({ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' })
    const emit = vi.fn()
    const stop = startRemoteEventForwarding(emit)
    say({ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }, { id: 'u2', role: 'user' })
    expect(told(emit)).toEqual([['chat', 'c1', 'thread:c1']])
    // Its checkpoints are not news: the reply is followed as it is written.
    say({ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }, { id: 'u2', role: 'user' }, { id: 'a2', role: 'assistant' })
    expect(told(emit)).toHaveLength(1)
    stop()
  })
})

describe('the end of a reply', () => {
  const runs = (emit: ReturnType<typeof vi.fn>) =>
    emit.mock.calls.map(([e]) => e.type).filter((t) => t.startsWith('run.') || t === 'push.notify')

  it('is told once, after the last step', () => {
    const emit = vi.fn()
    const stop = startRemoteEventForwarding(emit)
    const stopPush = startPushForwarding(emit)
    chat('submitted')
    chat('streaming')
    expect(runs(emit)).toEqual(['run.started'])
    // The model asked for a tool: the stream ends, the tool runs, it goes on.
    chat('ready')
    tools(true)
    vi.advanceTimersByTime(5000)
    tools(false)
    chat('submitted')
    vi.advanceTimersByTime(5000)
    expect(runs(emit)).toEqual(['run.started'])
    chat('ready')
    vi.advanceTimersByTime(5000)
    expect(runs(emit).sort()).toEqual(['push.notify', 'run.finished', 'run.started'])
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ category: 'chatReply', title: 'Reply finished' }))
    stop()
    stopPush()
  })

  it('says a reply failed when it did', () => {
    const emit = vi.fn()
    const stop = startPushForwarding(emit)
    chat('streaming')
    chat('error')
    vi.advanceTimersByTime(5000)
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ category: 'runFailed', title: 'Run failed' }))
    stop()
  })

  it('is not told after forwarding stopped', () => {
    const emit = vi.fn()
    const stop = startPushForwarding(emit)
    chat('streaming')
    chat('ready')
    stop()
    vi.advanceTimersByTime(5000)
    expect(emit).not.toHaveBeenCalled()
  })
})
