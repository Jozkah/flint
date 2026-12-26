/**
 * "Open in split view" from a row's menu and the Split shortcut: what opens
 * where, depending on the conversation on screen.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { toast } from 'sonner'
import { openWaitingApproval } from '@/hooks/useApprovalWaitNotifier'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import {
  PRIMARY_PANE,
  useSplitConversation,
} from '@/hooks/useSplitConversation'
import {
  currentPrimary,
  focusPane,
  followOpenedConversations,
  openInSplit,
  registerSplitNavigator,
  reportSplitResult,
  splitCurrent,
} from '@/lib/splitView'

const at = (path: string) => window.history.pushState({}, '', path)
const split = () => useSplitConversation.getState()

describe('split view entry points', () => {
  const navigate = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    useSplitConversation.setState({
      panes: [],
      sizes: [1],
      activePane: PRIMARY_PANE,
      maxPanes: 4,
    })
    useCoworkSessions.setState({ currentId: 'session-main' })
    registerSplitNavigator(navigate)
  })

  afterEach(() => {
    registerSplitNavigator(null)
    at('/')
  })

  it('knows the conversation the route shows', () => {
    expect(currentPrimary('/threads/abc')).toEqual({
      kind: 'chat',
      refId: 'abc',
    })
    expect(currentPrimary('/cowork')).toEqual({
      kind: 'cowork',
      refId: 'session-main',
    })
    expect(currentPrimary('/settings/general')).toBeNull()
  })

  it('opens a Cowork session beside a Chat thread', () => {
    at('/threads/thread-a')
    expect(openInSplit({ kind: 'cowork', refId: 'session-2' })).toBe('added')
    expect(split().panes).toMatchObject([
      { kind: 'cowork', refId: 'session-2' },
    ])
  })

  it('opens a Cowork session beside the current one', () => {
    at('/cowork')
    expect(openInSplit({ kind: 'cowork', refId: 'session-2' })).toBe('added')
    // The one already on screen only splits: an empty pane beside it.
    expect(openInSplit({ kind: 'cowork', refId: 'session-main' })).toBe(
      'shown'
    )
    expect(split().panes).toHaveLength(1)
  })

  it('from a page with no conversation, opens it with an empty pane beside', () => {
    at('/settings/general')
    expect(openInSplit({ kind: 'chat', refId: 'thread-z' })).toBe('primary')
    expect(navigate).toHaveBeenCalledWith({
      to: '/threads/$threadId',
      params: { threadId: 'thread-z' },
    })
    expect(split().panes).toHaveLength(1)
    expect(split().panes[0].refId).toBeUndefined()
  })

  it('says so when the panes are full', () => {
    at('/threads/thread-a')
    openInSplit({ kind: 'chat', refId: 'b' })
    openInSplit({ kind: 'chat', refId: 'c' })
    openInSplit({ kind: 'chat', refId: 'd' })
    const result = openInSplit({ kind: 'chat', refId: 'e' })
    expect(result).toBe('full')
    reportSplitResult(result, (key) => key)
    expect(toast.error).toHaveBeenCalledWith('chat:split.full')
  })

  it('opens a room beside a chat, and keeps one room on screen', () => {
    at('/threads/thread-a')
    expect(openInSplit({ kind: 'room', refId: 'room-1' })).toBe('added')
    // A second room replaces the first: the engine holds one open room.
    expect(openInSplit({ kind: 'room', refId: 'room-2' })).toBe('filled')
    expect(split().panes).toMatchObject([{ kind: 'room', refId: 'room-2' }])
  })

  it('from a room, another room opens in its place', () => {
    at('/rooms/room-1')
    expect(currentPrimary()).toEqual({ kind: 'room', refId: 'room-1' })
    expect(openInSplit({ kind: 'room', refId: 'room-2' })).toBe('primary')
    expect(navigate).toHaveBeenCalledWith({
      to: '/rooms/$roomId',
      params: { roomId: 'room-2' },
    })
    expect(openInSplit({ kind: 'chat', refId: 'thread-b' })).toBe('added')
  })

  it('moves between panes, wrapping, and focuses the composer', () => {
    at('/threads/thread-a')
    document.body.innerHTML = ''
    openInSplit({ kind: 'chat', refId: 'b' })
    openInSplit({ kind: 'chat', refId: 'c' })
    const [b, c] = split().panes
    const box = document.createElement('div')
    box.id = `conversation-pane-${b.id}`
    const input = document.createElement('textarea')
    box.appendChild(input)
    document.body.appendChild(box)

    split().setActivePane('primary')
    expect(focusPane(1)).toBe(true)
    expect(split().activePane).toBe(b.id)
    expect(document.activeElement).toBe(input)
    focusPane(1)
    expect(split().activePane).toBe(c.id)
    focusPane(1)
    expect(split().activePane).toBe('primary')
    focusPane(-1)
    expect(split().activePane).toBe(c.id)
    document.body.innerHTML = ''
  })

  it('the shortcut splits only where a conversation is on screen', () => {
    at('/settings/general')
    expect(splitCurrent()).toBe('unavailable')
    at('/threads/thread-a')
    expect(splitCurrent()).toBe('added')
    expect(split().panes).toHaveLength(1)
  })
})

/**
 * In a narrow window the panes take turns, so the main pane's conversation can
 * stand behind another one. Asking for it changes neither the selection nor
 * the address: nothing happened, and an approval it waited for stayed hidden.
 */
describe('opening the conversation the main pane already has', () => {
  const inFront = 'pane-2'

  /** The app's router, as far as these tests go, standing at `path`. */
  const routerAt = async (path: string) => {
    const root = createRootRoute()
    const page = (to: string) =>
      createRoute({ getParentRoute: () => root, path: to })
    const router = createRouter({
      routeTree: root.addChildren(
        ['/cowork', '/threads/$threadId', '/rooms/$roomId', '/overview'].map(
          page
        )
      ),
      history: createMemoryHistory({ initialEntries: [path] }),
    })
    await router.load()
    return router
  }

  beforeEach(() => {
    useSplitConversation.setState({
      panes: [{ id: inFront, kind: 'cowork', refId: 'session-2' }],
      sizes: [0.5, 0.5],
      activePane: inFront,
      maxPanes: 4,
    })
    useCoworkSessions.setState({
      currentId: 'session-main',
      sessions: [
        { id: 'session-main', title: 'Main', turns: [], messages: [{}] },
      ] as never,
    })
  })

  it('brings a Cowork session to the front', () => {
    useCoworkSessions.getState().selectSession('session-main')
    expect(split().activePane).toBe(PRIMARY_PANE)
  })

  it('brings the session to the front whose approval was pressed', () => {
    openWaitingApproval(
      { requestId: 'r1', threadId: 'session-main' },
      vi.fn()
    )
    expect(split().activePane).toBe(PRIMARY_PANE)
  })

  it.each([
    ['a chat', '/threads/thread-a'],
    ['a room', '/rooms/room-1'],
  ])('brings %s to the front', async (_what, address) => {
    const router = await routerAt(address)
    const stop = followOpenedConversations(router)
    await router.navigate({ to: address })
    stop()
    expect(split().activePane).toBe(PRIMARY_PANE)
  })

  it('also from a page that shows no conversation', async () => {
    const router = await routerAt('/overview')
    const stop = followOpenedConversations(router)
    await router.navigate({ to: '/threads/thread-a' })
    stop()
    expect(split().activePane).toBe(PRIMARY_PANE)
  })

  it('leaves the pane in front when only the page is asked for', async () => {
    const router = await routerAt('/overview')
    const stop = followOpenedConversations(router)
    await router.navigate({ to: '/cowork' })
    await router.navigate({ to: '/overview' })
    stop()
    expect(split().activePane).toBe(inFront)
  })
})
