// What the remote says about a chat is what the desktop shows for that chat.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContentType, MessageStatus, type ThreadMessage } from '@janhq/core'

const store = vi.hoisted(() => ({
  messages: [] as ThreadMessage[],
  attachments: [] as { id: string; name?: string }[],
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({
    messages: () => ({ fetchMessages: async () => store.messages }),
    threads: () => ({ updateThread: async () => undefined }),
    app: () => ({ getJanDataFolder: async () => 'C:/data' }),
  }),
}))
vi.mock('@/lib/extension', () => ({
  ExtensionManager: { getInstance: () => ({ getEngine: () => undefined, get: () => ({ listAttachments: async () => store.attachments }) }) },
}))

import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useMCPServers } from '@/hooks/useMCPServers'
import { useMessages } from '@/hooks/useMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useThreads } from '@/hooks/useThreads'
import { useWebSearchChoice } from '@/hooks/useWebSearchChoice'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'
import { VOICE_MODEL_ID } from '@/lib/voice/voiceModel'
import { chatExtras } from '../appExtrasChat'
import { appSources } from '../sources'

const msg = (id: string, role: 'user' | 'assistant', metadata: Record<string, unknown> = {}): ThreadMessage => ({
  id,
  object: 'thread.message',
  thread_id: 't1',
  role: role as ThreadMessage['role'],
  content: [{ type: ContentType.Text, text: { value: id, annotations: [] } }],
  status: MessageStatus.Ready,
  created_at: 1,
  completed_at: 1,
  metadata,
})

function chat(provider: Record<string, unknown>, model: Record<string, unknown>) {
  useModelProvider.setState({
    providers: [{ provider: 'openai', active: true, base_url: 'https://api.openai.com/v1', settings: [], models: [{ id: 'm1', ...model }], ...provider }],
  } as never)
  const p = (provider.provider as string) ?? 'openai'
  useThreads.setState({ threads: { t1: { id: 't1', title: 'T', model: { id: 'm1', provider: p }, assistants: [], metadata: {} } } } as never)
  useMessages.setState({ messages: { t1: store.messages } } as never)
}
const details = async () => (await chatExtras.chatDetails('t1'))!

beforeEach(() => {
  localStorage.clear()
  store.messages = []
  store.attachments = []
  useWebSearchChoice.setState({ byScope: {} })
  useGeneralSetting.setState({ reasoningDefault: 'model' })
  chat({}, {})
})

describe('a reply that failed', () => {
  it('says why, under the message the desktop marks', async () => {
    store.messages = [msg('u', 'user', { error: 'The key was refused' })]
    const [u] = await appSources.chatMessages('t1')
    expect(u.notes).toEqual([{ kind: 'error', text: 'The reply failed: The key was refused' }])
  })

  it('says so when the chat outgrew the model’s context', async () => {
    store.messages = [msg('u', 'user', { contextError: 'exceeds the available context size' })]
    const [u] = await appSources.chatMessages('t1')
    expect(u.notes?.[0].text).toContain('exceeds the available context size')
  })

  it('leaves a good message alone', async () => {
    store.messages = [msg('u', 'user'), msg('a', 'assistant')]
    expect((await appSources.chatMessages('t1')).every((m) => !m.notes)).toBe(true)
  })
})

describe('the chat’s web search', () => {
  it('follows Settings until this chat has its own choice', async () => {
    useWebSearchConfig.setState({ webSearchEnabled: true })
    expect((await details()).webSearch).toBe(true)
    useWebSearchChoice.getState().set('t1', false)
    expect((await details()).webSearch).toBe(false)
  })
})

describe('the chat’s effort', () => {
  it('is the default the model really runs with', async () => {
    chat({}, { capabilities: ['reasoning'], reasoningEfforts: ['low', 'medium', 'high'], defaultEffort: 'low' })
    const { effort } = await details()
    expect(effort?.levels.length).toBeGreaterThan(1)
    expect(effort?.value).toBe('low')
  })
})

describe('names', () => {
  it('uses the name the model was given on the computer', async () => {
    chat({}, { name: 'gpt-raw', displayName: 'My model' })
    expect((await details()).model?.name).toBe('My model')
  })

  it('names the provider as the desktop does', async () => {
    const section = (await details()).sections.find((s) => s.id === 'model')
    expect(section?.items[0].detail).toBe('OpenAI')
  })
})

describe('indexed files', () => {
  it('lists them, and does not claim they could not be read', async () => {
    const attachments = async () => (await details()).sections.find((s) => s.id === 'attachments')
    expect(JSON.stringify(await attachments())).not.toMatch(/could not be listed/i)
    store.attachments = [{ id: 'f1', name: 'handbook.pdf' }]
    expect((await attachments())?.items.map((i) => i.label)).toEqual(['handbook.pdf'])
  })
})

describe('lists', () => {
  it('offers only models that can chat', () => {
    chat({}, { capabilities: ['completion'] })
    const p = useModelProvider.getState().providers[0]
    useModelProvider.setState({
      providers: [
        {
          ...p,
          models: [
            ...p.models,
            { id: 'draw', capabilities: ['image_generation'] },
            { id: 'judge', capabilities: ['decision'] },
            { id: 'embed', embedding: true },
            { id: VOICE_MODEL_ID },
          ],
        },
      ],
    } as never)
    expect(appSources.providers().flatMap((x) => x.models.map((m) => m.id))).toEqual(['m1'])
  })

  it('shows a tool server as on only when the computer runs it', () => {
    useMCPServers.setState({ mcpServers: { a: { command: 'x', args: [], env: {}, active: true }, b: { command: 'y', args: [], env: {} } } } as never)
    expect(appSources.mcpServers().map((s) => [s.name, s.active])).toEqual([['a', true], ['b', false]])
  })
})
