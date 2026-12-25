// A chat's context figures as the remote gives them: the ones the desktop's own
// counter (useTokensCount) shows for that chat.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { useContextBreakdown } from '@/hooks/useContextBreakdown'
import { useMessages } from '@/hooks/useMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useThreads } from '@/hooks/useThreads'
import { recordListedWindows } from '@/lib/listedWindows'
import { chatExtras } from '../appExtrasChat'

const BASE = 'http://box:8000/v1'
const message = (id: string, role: 'user' | 'assistant', text: string, metadata?: Record<string, unknown>) =>
  ({ id, thread_id: 't1', role, content: [{ type: 'text', text: { value: text, annotations: [] } }], ...(metadata ? { metadata } : {}) }) as never

function chat(model: Record<string, unknown>, messages: unknown[]) {
  useModelProvider.setState({
    providers: [{ provider: 'box', active: true, base_url: BASE, settings: [], models: [{ id: 'm1', ...model }] }],
  } as never)
  useThreads.setState({ threads: { t1: { id: 't1', title: 'T', model: { id: 'm1', provider: 'box' }, assistants: [] } } } as never)
  useMessages.setState({ messages: { t1: messages } } as never)
}
const context = async () => (await chatExtras.chatDetails('t1'))?.context

describe('a chat’s context for the remote', () => {
  beforeEach(() => {
    localStorage.clear()
    useContextBreakdown.setState({ byId: {}, windowById: {}, windowModelById: {}, lastById: {} })
  })

  it('gives the window set on the model', async () => {
    chat({ contextWindow: 32_000 }, [])
    expect((await context())?.windowTokens).toBe(32_000)
  })

  it('gives the window the server was found to run with, for this model only', async () => {
    chat({}, [message('a', 'assistant', 'Hi', { usage: { totalTokens: 50 } })])
    useContextBreakdown.getState().setWindow('t1', 131_072, 'm1')
    expect((await context())?.windowTokens).toBe(131_072)
    useContextBreakdown.getState().setWindow('t1', 8192, 'other-model')
    expect((await context())?.windowTokens).toBeNull()
  })

  it('gives the window the provider listed for the model', async () => {
    chat({}, [])
    recordListedWindows(BASE, [{ id: 'm1', max_model_len: 65_536 }])
    expect((await context())?.windowTokens).toBe(65_536)
  })

  it('counts what the last request held, not a tool loop added up', async () => {
    chat({ contextWindow: 32_000 }, [
      message('u', 'user', 'Go'),
      message('a', 'assistant', 'Done', { usage: { totalTokens: 9000 }, contextTokens: 3100 }),
    ])
    expect((await context())?.usedTokens).toBe(3100)
  })

  it('counts a message sent since the last measured reply', async () => {
    chat({ contextWindow: 32_000 }, [
      message('a', 'assistant', 'Done', { usage: { totalTokens: 1000 } }),
      message('u', 'user', 'word '.repeat(400)),
    ])
    expect((await context())?.usedTokens).toBeGreaterThan(1200)
  })
})
