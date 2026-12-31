import { isMainWindow } from '@/lib/mainWindow'
import { isTauriBuild } from '@/lib/platform/tauriBuild'
import { useEffect, useRef } from 'react'
import { invokeCommand } from '@/lib/backend'
import { create } from 'zustand'
import { listen } from '@tauri-apps/api/event'
import { tabUrl, useWebPreview } from '@/hooks/useWebPreview'

export const OPEN_PANE_EVENT = 'browser-agent://open-pane'
export const SHOW_TAB_EVENT = 'browser-agent://show-tab'
export const CLOSE_TAB_EVENT = 'browser-agent://close-tab'
export const NEW_TAB_EVENT = 'web-preview://new-tab'
export const STATE_EVENT = 'browser-agent://state'
export const BLOCKED_EVENT = 'browser-agent://blocked'
export const DOMAIN_REQUEST_EVENT = 'browser-agent://domain-request'

/** The pane counts as Flint's for this long after its last call. */
const LEASE_MS = 10 * 60 * 1000

type PaneState = {
  /** Flint has control: a run of its uses the pane. */
  active: boolean
  /** The user took over: Flint's calls wait until they hand it back. */
  paused: boolean
  /** One of them is waiting now. */
  waiting: boolean
  host: string | null
  apply: (s: Partial<Pick<PaneState, 'active' | 'paused' | 'waiting' | 'host'>>) => void
}

export const useBrowserAgentPane = create<PaneState>()((set) => ({
  active: false,
  paused: false,
  waiting: false,
  host: null,
  apply: (s) =>
    set((prev) => ({
      active: s.active ?? prev.active,
      paused: s.paused ?? prev.paused,
      waiting: s.waiting ?? prev.waiting,
      host: s.host === undefined ? prev.host : s.host,
    })),
}))

export const stopBrowserAgent = () => invokeCommand('browser_agent_stop')
/** Flint goes on in the tab in front, which the backend has to know first. */
export const resumeBrowserAgent = async () => {
  await reportTabs()
  await invokeCommand('browser_agent_resume')
}

/**
 * The pane Flint drives is the main window's. The chat windows mount one as well
 * (one of them waits hidden), and an event meant for the main window reaches the
 * listeners of every window: they must not open Flint's pages a second time.
 */
const hasFlintsPane = () => isTauriBuild() && isMainWindow()

/** What the backend was last told about the tabs. */
let reported = ''
/** One after the other, so an older list never arrives after a newer one. */
let reporting: Promise<void> = Promise.resolve()

/** Tell the backend which tabs there are: Flint's calls act on the one in front. */
export function reportTabs(): Promise<void> {
  if (!hasFlintsPane()) return Promise.resolve()
  reporting = reporting.then(async () => {
    const { tabs, activeId } = useWebPreview.getState()
    const now = tabs.map((t) => ({
      id: t.id,
      url: tabUrl(t),
      title: t.title,
      by_agent: t.byFlint,
      active: t.id === activeId,
    }))
    const key = JSON.stringify(now)
    if (key === reported) return
    try {
      await invokeCommand('browser_agent_tabs', { tabs: now })
      reported = key
    } catch {
      // Told again with the next change.
    }
  })
  return reporting
}

/**
 * Listens for the backend's browser-agent events: open the pane when Flint asks
 * for a page, track whether it is driving, and say so when a page was refused.
 * Keeps the backend told about the tabs. Mounted once with the pane.
 */
export function useBrowserAgentEvents(
  onBlocked?: (e: { url: string; reason: string }) => void,
  onDomainRequest?: (e: { url: string; host: string; tab?: string }) => void
) {
  const onBlockedRef = useRef(onBlocked)
  onBlockedRef.current = onBlocked
  const onDomainRef = useRef(onDomainRequest)
  onDomainRef.current = onDomainRequest
  useEffect(() => {
    if (!hasFlintsPane()) return
    let expiry: ReturnType<typeof setTimeout> | undefined
    const unlisten: Array<() => void> = []
    let live = true
    const keep = (p: Promise<() => void>) =>
      p.then((u) => (live ? unlisten.push(u) : u())).catch(() => {})

    void reportTabs()
    unlisten.push(useWebPreview.subscribe(() => void reportTabs()))
    keep(
      listen<{ url: string; tab: string; recreate?: boolean }>(OPEN_PANE_EVENT, ({ payload }) => {
        const preview = useWebPreview.getState()
        preview.openForFlint(payload.url, payload.tab)
        // The backend asked twice and no native view appeared: it failed to
        // start (or fell back to the iframe). It is built once more from scratch.
        if (payload.recreate) preview.rebuildTab(payload.tab)
      })
    )
    keep(
      listen<{ tab: string }>(SHOW_TAB_EVENT, ({ payload }) =>
        useWebPreview.getState().selectTab(payload.tab)
      )
    )
    keep(
      listen<{ tab: string }>(CLOSE_TAB_EVENT, ({ payload }) =>
        useWebPreview.getState().closeTab(payload.tab)
      )
    )
    keep(
      listen<{ active: boolean; paused: boolean; waiting?: boolean; host: string | null }>(
        STATE_EVENT,
        ({ payload }) => {
          useBrowserAgentPane.getState().apply(payload)
          // Taken over and closed at once: nobody could hand it back any more.
          if (payload.paused && !useWebPreview.getState().open) {
            void resumeBrowserAgent().catch(() => {})
          }
          clearTimeout(expiry)
          if (payload.active) {
            expiry = setTimeout(
              () => useBrowserAgentPane.getState().apply({ active: false }),
              LEASE_MS
            )
          }
        }
      )
    )
    keep(
      listen<{ url: string; reason: string }>(BLOCKED_EVENT, ({ payload }) =>
        onBlockedRef.current?.(payload)
      )
    )
    keep(
      listen<{ url: string; host: string; tab?: string }>(DOMAIN_REQUEST_EVENT, ({ payload }) =>
        onDomainRef.current?.(payload)
      )
    )
    return () => {
      live = false
      reported = ''
      clearTimeout(expiry)
      unlisten.forEach((u) => u())
    }
  }, [])
}

/**
 * A page in the pane opened a window of its own (a link meant for a new tab):
 * it becomes a tab in front, or behind the one Flint is working in. `onFull`
 * when there are as many as there may be.
 */
export function useNewPreviewTabs(onFull: () => void) {
  const full = useRef(onFull)
  full.current = onFull
  useEffect(() => {
    if (!hasFlintsPane()) return
    let stop: (() => void) | undefined
    let live = true
    listen<{ from: string; url: string }>(NEW_TAB_EVENT, ({ payload }) => {
      const preview = useWebPreview.getState()
      if (!preview.tabs.some((t) => t.id === payload.from)) return
      const behind = useBrowserAgentPane.getState().active
      if (!preview.openTab(payload.url, behind) && !behind) full.current()
    })
      .then((u) => (live ? (stop = u) : u()))
      .catch(() => {})
    return () => {
      live = false
      stop?.()
    }
  }, [])
}
