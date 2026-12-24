import { toast } from 'sonner'
import { route } from '@/constants/routes'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import {
  PRIMARY_PANE,
  useSplitConversation,
  type AddPaneResult,
  type SplitTarget,
} from '@/hooks/useSplitConversation'

/**
 * Opening conversations in split view from outside the panes: a row's menu,
 * the keyboard shortcut, a header button.
 *
 * Split view lives on the two routes that show a conversation -- a Chat
 * thread and Cowork -- where the route's conversation is the main pane. From
 * anywhere else, the conversation asked for opens as the main one first.
 */

type Navigate = (to: {
  to: string
  params?: Record<string, string>
}) => unknown

let navigator: Navigate | null = null

/** Registered once by the app shell, which owns the router. */
export function registerSplitNavigator(fn: Navigate | null) {
  navigator = fn
}

const threadPath = /^\/threads\/([^/]+)\/?$/
const roomPath = /^\/rooms\/([^/]+)\/?$/

/** The conversation the route shows, if the route shows one. */
export function currentPrimary(
  pathname: string = typeof window === 'undefined'
    ? ''
    : window.location.pathname
): SplitTarget | null {
  const thread = threadPath.exec(pathname)
  if (thread) return { kind: 'chat', refId: decodeURIComponent(thread[1]) }
  const room = roomPath.exec(pathname)
  if (room) return { kind: 'room', refId: decodeURIComponent(room[1]) }
  if (pathname === route.cowork || pathname === `${route.cowork}/`) {
    return {
      kind: 'cowork',
      refId: useCoworkSessions.getState().currentId ?? undefined,
    }
  }
  return null
}

/**
 * Going to a chat's or a room's address shows it, also when it was the main
 * pane's already and another pane stood in front: neither the address nor the
 * conversation changes then. A Cowork session has no address of its own, so
 * `selectSession` does this for it. Returns what ends it.
 */
export function followOpenedConversations(router: {
  subscribe: (
    event: 'onBeforeNavigate',
    fn: (e: { toLocation: { pathname: string } }) => void
  ) => () => void
}): () => void {
  return router.subscribe('onBeforeNavigate', ({ toLocation }) => {
    const { pathname } = toLocation
    if (threadPath.test(pathname) || roomPath.test(pathname)) {
      useSplitConversation.getState().setActivePane(PRIMARY_PANE)
    }
  })
}

/** Show `target` as the route's own conversation. */
export function openAsPrimary(target: SplitTarget) {
  if (!target.refId || !navigator) return
  if (target.kind === 'chat') {
    navigator({
      to: route.threadsDetail,
      params: { threadId: target.refId },
    })
  } else if (target.kind === 'room') {
    navigator({ to: route.roomDetail, params: { roomId: target.refId } })
  } else {
    useCoworkSessions.getState().selectSession(target.refId)
    navigator({ to: route.cowork })
  }
}

export type SplitOpenResult = AddPaneResult | 'primary' | 'unavailable'

/** "Open in split view" on a conversation. */
export function openInSplit(target: SplitTarget): SplitOpenResult {
  const split = useSplitConversation.getState()
  const primary = currentPrimary()
  if (!primary) {
    // Nothing on screen to split with: open it, with an empty pane beside.
    if (!navigator) return 'unavailable'
    openAsPrimary(target)
    if (split.panes.length === 0) split.addPane()
    return 'primary'
  }
  if (primary.kind === target.kind && primary.refId === target.refId) {
    split.setActivePane('primary')
    return split.panes.length === 0 ? split.addPane() : 'shown'
  }
  // One room on screen at a time: another room replaces the route's.
  if (primary.kind === 'room' && target.kind === 'room') {
    if (!navigator) return 'unavailable'
    openAsPrimary(target)
    return 'primary'
  }
  return split.addPane(target)
}

/**
 * Move to the pane `step` places over the active one, and put the keyboard
 * in it: its composer if it has one, otherwise the pane itself.
 */
export function focusPane(step: number): boolean {
  const split = useSplitConversation.getState()
  if (split.panes.length === 0 || !currentPrimary()) return false
  const id = split.cyclePane(step)
  if (typeof document !== 'undefined') {
    const el = document.getElementById(`conversation-pane-${id}`)
    const target =
      el?.querySelector<HTMLElement>('textarea, [contenteditable="true"]') ??
      el
    target?.focus?.()
  }
  return true
}

/** Split the conversation on screen: an empty pane opens beside it. */
export function splitCurrent(): SplitOpenResult {
  if (!currentPrimary()) return 'unavailable'
  return useSplitConversation.getState().addPane()
}

type Translate = (key: string, options?: Record<string, unknown>) => string

/** Says why nothing opened, when nothing did. */
export function reportSplitResult(result: SplitOpenResult, t: Translate) {
  if (result === 'full') {
    toast.error(
      t('chat:split.full', {
        count: useSplitConversation.getState().maxPanes,
      })
    )
  } else if (result === 'unavailable') {
    toast.error(t('chat:split.unavailable'))
  }
}
