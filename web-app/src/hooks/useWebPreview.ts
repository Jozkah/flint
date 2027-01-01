import { create } from 'zustand'
import { isPreviewableUrl } from '@/lib/webPreview'

export type PreviewSurface = 'side' | 'pip'

/**
 * The most tabs the pane keeps, as the backend does (`MAX_PANE_TABS`): on the
 * desktop each one is a webview of its own.
 */
export const MAX_PREVIEW_TABS = 8

export type PreviewTab = {
  id: string
  /** The addresses the tab was at; an empty one is the start page. */
  history: string[]
  index: number
  /** Title the page reports; empty until it does. */
  title: string
  loading: boolean
  /** Shows a page Flint went to, not one of the user's. */
  byFlint: boolean
  /** How often the page was asked for again. */
  reloads: number
  /** How often the tab's view was built anew. */
  epoch: number
}

export const tabUrl = (tab: PreviewTab | undefined): string =>
  tab?.history[tab.index] ?? ''

type WebPreviewState = {
  open: boolean
  surface: PreviewSurface
  /** Shown large over the app; `surface` is where it goes back to. */
  enlarged: boolean
  tabs: PreviewTab[]
  /** The tab in front; null while the pane is closed. */
  activeId: string | null
  /** The address of the tab in front; empty on the start page. */
  url: () => string
  canGoBack: () => boolean
  canGoForward: () => boolean
  /** Show a page in the tab in front, opening the pane when it is closed. */
  openUrl: (url: string) => void
  /** Show a page of Flint's in the tab `id`, which is made when it is not there. */
  openForFlint: (url: string, id: string) => void
  /**
   * A new tab in front, or `behind` it; blank without an address. False when
   * there are too many.
   */
  openTab: (url?: string, behind?: boolean) => boolean
  selectTab: (id: string) => void
  closeTab: (id: string) => void
  /** Flint goes on in the tab in front. */
  giveToFlint: () => void
  /** The rest is about the tab in front unless another one is named. */
  navigate: (url: string, id?: string, byFlint?: boolean) => void
  /** Redirects rewrite the current entry instead of growing the history. */
  replaceUrl: (url: string, id?: string) => void
  setTitle: (title: string, id?: string) => void
  setLoading: (loading: boolean, id?: string) => void
  back: () => void
  forward: () => void
  reload: () => void
  rebuildTab: (id: string) => void
  /** The open pane's box in CSS px (any surface); null while closed. */
  paneRect: { left: number; top: number; right: number; bottom: number } | null
  setPaneRect: (rect: WebPreviewState['paneRect']) => void
  close: () => void
  setSurface: (s: PreviewSurface) => void
  setEnlarged: (enlarged: boolean) => void
}

/** The user's tabs are numbered here, Flint's by the backend (`a1`). */
let made = 0

const newTab = (url: string, id = `u${++made}`, byFlint = false): PreviewTab => ({
  id,
  history: [url],
  index: 0,
  title: '',
  loading: false,
  byFlint,
  reloads: 0,
  epoch: 0,
})

const gone = (tab: PreviewTab, url: string): Partial<PreviewTab> => {
  const history = [...tab.history.slice(0, tab.index + 1), url]
  return { history, index: history.length - 1 }
}

/**
 * Global state for the in-app web preview: its tabs, each with a small browsing
 * history so the toolbar can offer back and forward. `surface` is a per-session
 * preference kept across close and reopen. Non-http addresses are ignored, never
 * shown.
 */
export const useWebPreview = create<WebPreviewState>((set, get) => {
  const front = () => get().tabs.find((t) => t.id === get().activeId)
  const change = (
    id: string | null | undefined,
    how: (tab: PreviewTab) => Partial<PreviewTab>
  ) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === (id ?? s.activeId) ? { ...t, ...how(t) } : t)),
    }))
  const step = (by: number) =>
    change(null, (t) => {
      const index = Math.min(t.history.length - 1, Math.max(0, t.index + by))
      return index === t.index ? {} : { index, title: '', loading: false, byFlint: false }
    })

  return {
    open: false,
    surface: 'side',
    enlarged: false,
    tabs: [],
    activeId: null,
    url: () => tabUrl(front()),
    canGoBack: () => (front()?.index ?? 0) > 0,
    canGoForward: () => {
      const tab = front()
      return !!tab && tab.index < tab.history.length - 1
    },
    openUrl: (url) => {
      if (!isPreviewableUrl(url)) return
      if (front()) {
        set({ open: true })
        if (url !== get().url()) get().navigate(url)
        return
      }
      const tab = newTab(url)
      set({ open: true, tabs: [tab], activeId: tab.id })
    },
    openForFlint: (url, id) => {
      if (!isPreviewableUrl(url)) return
      const tab = get().tabs.find((t) => t.id === id)
      if (!tab) {
        set((s) => ({ tabs: [...s.tabs, newTab(url, id, true)] }))
      } else if (tabUrl(tab) !== url) {
        get().navigate(url, id, true)
      } else {
        change(id, () => ({ byFlint: true }))
      }
      set({ open: true, activeId: id })
    },
    openTab: (url = '', behind = false) => {
      if (get().tabs.length >= MAX_PREVIEW_TABS || (url && !isPreviewableUrl(url))) return false
      const tab = newTab(url)
      set((s) => {
        // Beside the tab in front, like in any browser.
        const at = s.tabs.findIndex((t) => t.id === s.activeId) + 1
        return {
          open: true,
          tabs: [...s.tabs.slice(0, at), tab, ...s.tabs.slice(at)],
          activeId: behind ? s.activeId : tab.id,
        }
      })
      return true
    },
    selectTab: (id) => {
      if (get().tabs.some((t) => t.id === id)) set({ activeId: id })
    },
    closeTab: (id) => {
      const { tabs, activeId } = get()
      const at = tabs.findIndex((t) => t.id === id)
      if (at < 0) return
      const left = tabs.filter((t) => t.id !== id)
      if (left.length === 0) {
        get().close()
        return
      }
      set({ tabs: left, activeId: id === activeId ? left[Math.min(at, left.length - 1)].id : activeId })
    },
    giveToFlint: () => change(null, () => ({ byFlint: true })),
    navigate: (url, id, byFlint = false) => {
      if (!isPreviewableUrl(url)) return
      change(id, (t) => ({ ...gone(t, url), title: '', byFlint }))
    },
    replaceUrl: (url, id) => {
      if (!isPreviewableUrl(url)) return
      change(id, (t) => ({
        history: t.history.map((h, i) => (i === t.index ? url : h)),
      }))
    },
    setTitle: (title, id) => change(id, () => ({ title })),
    setLoading: (loading, id) => change(id, () => ({ loading })),
    back: () => step(-1),
    forward: () => step(1),
    reload: () => change(null, (t) => ({ reloads: t.reloads + 1 })),
    rebuildTab: (id) => change(id, (t) => ({ epoch: t.epoch + 1, loading: false })),
    paneRect: null,
    setPaneRect: (paneRect) =>
      set((s) => {
        const a = s.paneRect
        if (
          a === paneRect ||
          (a &&
            paneRect &&
            a.left === paneRect.left &&
            a.top === paneRect.top &&
            a.right === paneRect.right &&
            a.bottom === paneRect.bottom)
        )
          return {}
        return { paneRect }
      }),
    close: () =>
      set({ open: false, enlarged: false, tabs: [], activeId: null, paneRect: null }),
    setSurface: (surface) => set({ surface }),
    setEnlarged: (enlarged) => set({ enlarged }),
  }
})
