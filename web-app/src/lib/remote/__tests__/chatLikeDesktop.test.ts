// What the remote says about a chat is what the desktop shows for that chat.
import { renderHook } from '@testing-library/react'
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
import { joinMentionBlocks } from '@/lib/chatMentions'
import { injectFilesIntoPrompt } from '@/lib/fileMetadata'
import { slashMarker } from '@/lib/slashCommands'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'
import { VOICE_MODEL_ID } from '@/lib/voice/voiceModel'
import { useChatSessions } from '@/stores/chat-session-store'
import { useMessageErrors } from '@/stores/message-errors'
import { answerActions } from '../appActionsAnswers'
import { chatExtras } from '../appExtrasChat'
import { useRemoteChatActions } from '../composer'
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
  useChatSessions.setState({ sessions: {} })
  useMessageErrors.setState({ errors: {} })
  useWebSearchChoice.setState({ byScope: {} })
  useGeneralSetting.setState({ reasoningDefault: 'model' })
  chat({}, {})
})

describe('a question', () => {
  const asked = async (text: string, metadata: Record<string, unknown> = {}) => {
    store.messages = [
      { ...msg('u', 'user', metadata), content: [{ type: ContentType.Text, text: { value: text, annotations: [] } }] },
    ]
    return (await appSources.chatMessages('t1'))[0]
  }

  it('names the documents sent with it instead of the list made for the model', async () => {
    const text = injectFilesIntoPrompt('Where is the key?', [
      { id: 'notes.txt', name: 'notes.txt', type: 'txt', size: 83, injectionMode: 'inline' },
    ])
    expect(await asked(text)).toMatchObject({
      text: 'Where is the key?',
      attachments: [{ name: 'notes.txt', kind: 'file' }],
    })
  })

  it('names a mentioned conversation without printing it', async () => {
    const block = '<conversation-mention kind="chat" id="abc" title="Berths" chars="9" messages="2">\nold words\n</conversation-mention>'
    expect((await asked(joinMentionBlocks('Go on from there', [block]))).text).toBe('Go on from there')
  })

  it('reads a command as it was typed', async () => {
    const text = `${slashMarker({ kind: 'command', name: 'review', args: 'the parser' })}Review the code in full`
    expect((await asked(text)).text).toBe('/review the parser')
  })

  it('keeps what the person wrote about thinking tags', async () => {
    expect((await asked('What does <think>a</think> do?')).text).toBe('What does <think>a</think> do?')
  })
})

describe('editing a question from a phone', () => {
  it('keeps the documents it was sent with', async () => {
    const files = [{ id: 'notes.txt', name: 'notes.txt', injectionMode: 'inline' as const }]
    const sent = injectFilesIntoPrompt('Where is the key?', files)
    useMessages.setState({
      messages: { t1: [{ ...msg('u', 'user'), content: [{ type: ContentType.Text, text: { value: sent, annotations: [] } }] }] },
    } as never)
    const edit = vi.fn()
    const { unmount } = renderHook(() => useRemoteChatActions('t1', { edit, regenerate: vi.fn() }))
    await answerActions().chatAct?.('t1', { type: 'edit', messageId: 'u', text: 'Who has the key?' })
    expect(edit).toHaveBeenCalledWith('u', injectFilesIntoPrompt('Who has the key?', files))
    unmount()
  })
})

describe('a reply that was stopped', () => {
  it('says so: without a word written yet there would be nothing to see', async () => {
    store.messages = [msg('u', 'user'), msg('a', 'assistant', { stopped: true })]
    const [, a] = await appSources.chatMessages('t1')
    expect(a.notes).toEqual([{ kind: 'stopped', text: 'Stopped.' }])
  })
})

describe('a reply that failed', () => {
  it('says why, under the message the desktop marks', async () => {
    store.messages = [msg('u', 'user', { error: 'The key was refused' })]
    const [u] = await appSources.chatMessages('t1')
    expect(u.notes).toEqual([{ kind: 'error', text: 'The reply failed: The key was refused' }])
  })

  it('says why when the reply failed before it was saved', async () => {
    // The desktop puts the reason on the empty reply on its screen, which is never stored.
    store.messages = [msg('u0', 'user'), msg('a0', 'assistant'), msg('u', 'user')]
    useChatSessions.setState({
      sessions: { t1: { chat: { messages: [{ id: 'u0', role: 'user' }, { id: 'a0', role: 'assistant' }, { id: 'u', role: 'user' }, { id: 'live', role: 'assistant' }] } } },
    } as never)
    useMessageErrors.setState({ errors: { live: 'Couldn’t reach the provider' } })
    const [u0, a0, u] = await appSources.chatMessages('t1')
    expect(u.notes).toEqual([{ kind: 'error', text: 'The reply failed: Couldn’t reach the provider' }])
    expect(u0.notes ?? a0.notes).toBeUndefined()
  })

  it('says all of it', async () => {
    const long = 'The connection failed. '.repeat(30).trim()
    store.messages = [msg('u', 'user', { error: long })]
    expect((await appSources.chatMessages('t1'))[0].notes?.[0].text).toBe(`The reply failed: ${long}`)
  })

  it('says why before the reason is saved with the message', async () => {
    store.messages = [msg('u', 'user')]
    useMessageErrors.setState({ errors: { u: 'The key was refused' } })
    const [u] = await appSources.chatMessages('t1')
    expect(u.notes?.[0].text).toContain('The key was refused')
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
