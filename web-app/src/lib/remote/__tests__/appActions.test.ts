import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  createThread: vi.fn(async (_m: unknown, _t: unknown, _a?: unknown) => ({ id: 't-new' })),
  chooseSearch: vi.fn(),
  describer: null as unknown,
  plan: vi.fn(),
  setSearchForAll: vi.fn(),
  deleteThread: vi.fn(),
  busy: {} as Record<string, boolean>,
  composerFor: vi.fn(),
  waitForComposer: vi.fn(),
  stopFn: vi.fn(),
  holdQueue: vi.fn(),
  updateProvider: vi.fn(),
  store: (state: unknown) => ({ getState: () => state }),
}))

vi.mock('@/hooks/useThreads', () => ({
  useThreads: h.store({
    createThread: h.createThread,
    deleteThread: h.deleteThread,
    currentThreadId: null,
    threads: {},
  }),
}))
vi.mock('@/hooks/useCoworkSessions', () => ({ useCoworkSessions: h.store({}) }))
vi.mock('@/hooks/useCoworkRun', () => ({ useCoworkRun: h.store({ runs: {} }) }))
vi.mock('@/hooks/useAppState', () => ({
  useAppState: { getState: () => ({ busyThreads: h.busy }) },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: h.store({
    selectedProvider: 'p',
    selectedModel: { id: 'm' },
    providers: [],
    getProviderByName: () => ({ models: [{ id: 'm' }] }),
    updateProvider: h.updateProvider,
  }),
}))
vi.mock('@/hooks/useWebSearchConfig', () => ({
  useWebSearchConfig: h.store({ setWebSearchEnabled: h.setSearchForAll }),
}))
vi.mock('@/hooks/useWebSearchChoice', () => ({
  useWebSearchChoice: h.store({ set: h.chooseSearch }),
  coworkWebSearchScope: (id: string) => `cowork:${id}`,
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: h.store({ currentAssistant: { id: 'quartz', name: 'Quartz' } }),
}))
vi.mock('@/hooks/useDirectEditGrants', () => ({ useDirectEditGrants: h.store({}) }))
vi.mock('@/hooks/useToolApprovalRequests', () => ({
  allApprovalRequests: () => [],
  canTemporarilyAllowGit: () => false,
  useToolApprovalRequests: h.store({}),
}))
vi.mock('@/stores/message-queue-store', () => ({
  useMessageQueue: h.store({ queues: {}, holdQueue: h.holdQueue }),
}))
vi.mock('@/lib/coworkRunner', () => ({ abortAll: vi.fn(), abortRun: vi.fn(), answerAsk: vi.fn() }))
vi.mock('../appAsks', () => ({ appAsks: {} }))
vi.mock('../appPrompts', () => ({ appPrompts: {}, respondAppPrompt: vi.fn() }))
vi.mock('@/lib/rooms/controller', () => ({ roomController: { stop: vi.fn() } }))
vi.mock('@/lib/rooms/persistence', () => ({ getRoomPersistence: () => ({}) }))
vi.mock('@/lib/rooms/store', () => ({ useRoomsStore: h.store({ runningRoomIds: [] }) }))
vi.mock('@/lib/permissionRequest', () => ({ describePermissionRequest: vi.fn() }))
vi.mock('@/lib/models', () => ({ resolveThreadModelId: (_p: unknown, id: unknown) => id }))
vi.mock('../api', () => ({ remoteApi: { takeUploads: async () => [] } }))
vi.mock('../composer', () => ({
  composerFor: (...a: unknown[]) => h.composerFor(...a),
  waitForChatActions: vi.fn(),
  waitForComposer: (...a: unknown[]) => h.waitForComposer(...a),
}))
vi.mock('@/lib/resolveReplyModel', () => ({ resolveReplyModel: () => undefined }))
vi.mock('@/hooks/useModelEvidence', () => ({
  useModelEvidence: h.store({ preferredModel: undefined }),
}))
vi.mock('@/utils/getModelToStart', () => ({ getLastUsedModel: () => undefined }))
vi.mock('@/hooks/useChatAttachments', () => ({
  useChatAttachments: h.store({ setAttachments: vi.fn() }),
}))
vi.mock('@/hooks/useAttachments', () => ({ useAttachments: h.store({ parseMode: 'auto' }) }))
vi.mock('@/i18n/react-i18next-compat', () => ({ i18n: { t: (k: string) => k } }))
vi.mock('@/lib/imageDescription', () => ({ currentDescriber: () => h.describer }))
vi.mock('../attachments', () => ({ planAttachments: h.plan }))

import { appActions } from '../appActions'
import { useChatSessions } from '@/stores/chat-session-store'

describe('appActions chat stop', () => {
  const navigate = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    h.busy = { c1: true }
    useChatSessions.setState({ sessions: {} })
  })

  it('opens an unmounted chat, waits for the composer, then stops it', async () => {
    h.composerFor.mockReturnValue(null)
    h.waitForComposer.mockResolvedValue({ stop: h.stopFn, send: vi.fn() })
    expect(await appActions(navigate).stop('chat', 'c1')).toBe(true)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(h.waitForComposer).toHaveBeenCalledWith('chat', 'c1')
    expect(h.stopFn).toHaveBeenCalled()
  })

  it('stops a mounted chat without navigating', async () => {
    h.composerFor.mockReturnValue({ stop: h.stopFn, send: vi.fn() })
    expect(await appActions(navigate).stop('chat', 'c1')).toBe(true)
    expect(navigate).not.toHaveBeenCalled()
    expect(h.stopFn).toHaveBeenCalled()
  })

  it('reports unavailable when the composer never mounts', async () => {
    h.composerFor.mockReturnValue(null)
    h.waitForComposer.mockResolvedValue(null)
    await expect(appActions(navigate).stop('chat', 'c1')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('returns false for a chat that is not busy', async () => {
    h.busy = {}
    expect(await appActions(navigate).stop('chat', 'c1')).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  // `busyThreads` only marks a chat's tools. While its reply was coming in,
  // the phone's Stop did nothing and its next message went into the reply.
  it('stops a chat whose reply is coming in, and queues what is sent to it', async () => {
    h.busy = {}
    useChatSessions.setState({ sessions: { c1: { isStreaming: true } } } as never)
    h.composerFor.mockReturnValue({ stop: h.stopFn, send: vi.fn() })
    expect(appActions(navigate).chatBusy('c1')).toBe(true)
    expect(await appActions(navigate).stop('chat', 'c1')).toBe(true)
    expect(h.stopFn).toHaveBeenCalled()
  })

  it('holds what is queued before it stops, so none of it starts the chat again', async () => {
    h.composerFor.mockReturnValue({ stop: h.stopFn, send: vi.fn() })
    await appActions(navigate).stop('chat', 'c1')
    expect(h.holdQueue).toHaveBeenCalledWith('c1')
    expect(h.holdQueue.mock.invocationCallOrder[0]).toBeLessThan(
      h.stopFn.mock.invocationCallOrder[0]
    )
  })
})

describe('appActions createChat hand-off', () => {
  beforeEach(() => vi.clearAllMocks())

  it('applies the phone reasoning toggle to the model the chat really got', async () => {
    vi.stubGlobal('sessionStorage', { setItem: () => {} })
    await appActions(vi.fn()).createChat({ text: 'hi', reasoning: 'off' })
    expect(h.updateProvider).toHaveBeenCalledWith('p', {
      models: [
        expect.objectContaining({
          id: 'm',
          settings: { reasoning: expect.objectContaining({ controller_props: { value: 'off' } }) },
        }),
      ],
    })
    vi.unstubAllGlobals()
  })

  it('starts it with the assistant the computer has selected, as the desktop does', async () => {
    vi.stubGlobal('sessionStorage', { setItem: () => {} })
    await appActions(vi.fn()).createChat({ text: 'hi' })
    expect(h.createThread).toHaveBeenCalledWith({ id: 'm', provider: 'p' }, 'hi', { id: 'quartz', name: 'Quartz' })
    expect(h.chooseSearch).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('keeps a web search choice with that chat, not with every chat', async () => {
    vi.stubGlobal('sessionStorage', { setItem: () => {} })
    await appActions(vi.fn()).createChat({ text: 'hi', webSearch: false })
    expect(h.chooseSearch).toHaveBeenCalledWith('t-new', false)
    appActions(vi.fn()).setSessionWebSearch('cowork', 'w1', true)
    expect(h.chooseSearch).toHaveBeenCalledWith('cowork:w1', true)
    expect(h.setSearchForAll).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('deletes the new thread and reports unavailable when sessionStorage rejects the write', async () => {
    vi.stubGlobal('sessionStorage', {
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    })
    const navigate = vi.fn()
    await expect(appActions(navigate).createChat({ text: 'hello' })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(h.createThread).toHaveBeenCalledTimes(1)
    expect(h.deleteThread).toHaveBeenCalledWith('t-new')
    expect(navigate).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe('appActions images', () => {
  const planned = async () => {
    await appActions(vi.fn()).prepareAttachments('d', { kind: 'chat', id: null }, [])
    return h.plan.mock.lastCall?.[1]
  }

  it('takes an image for a model that cannot see only when another model can describe it', async () => {
    h.describer = null
    expect(await planned()).toMatchObject({ vision: false })
    h.describer = { modelId: 'seer' }
    expect(await planned()).toMatchObject({ vision: true })
    h.describer = null
  })
})
