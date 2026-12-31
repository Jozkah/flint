import { useEffect } from 'react'
import { invokeCommand } from '@/lib/backend'
import { create } from 'zustand'
import { BROWSER_TOOL_EVENT } from '@/lib/browserTool'
import type { BrowserPrompt, BrowserRefusal } from '@/lib/browserTakeover'
import { useWebPreviewSettings } from '@/hooks/useWebPreviewSettings'

/**
 * A mirror of what the agent's `browser` tool is doing.
 *
 * The agent drives a separate, throwaway, confined browser. This store only
 * ever holds what the backend *reports* about it -- address, title, tabs, who
 * has control, the last action, and a picture -- and the panel that shows it
 * renders that picture. Nothing here loads the page or scripts any webview, so
 * the page gets nowhere near Flint's own preview or profile. What a user who
 * took over does in the panel goes the other way (lib/browserTakeover.ts).
 */

export type BrowserToolTab = { id: string; title: string; active: boolean }

/**
 * What the backend announces (`browser::session::Activity`, camelCase). A
 * `frame` carries only the live view's latest picture: the rest of the view is
 * what the last action reported.
 */
export type BrowserToolActivity = {
  sessionId: string
  runId: string
  kind: 'open' | 'action' | 'screenshot' | 'frame' | 'state' | 'closed'
  action: string
  url: string
  title: string
  screenshot: string | null
  tabs?: BrowserToolTab[]
  state?: BrowserToolWindow
}

/** The window around the page (`browser::session::WindowState`). */
export type BrowserToolWindow = {
  control: 'flint' | 'user'
  /** Flint waits for the user to hand the browser back. */
  waiting: boolean
  tabs: BrowserToolTab[]
  /** Where the tab in front is; empty for a blank one. */
  address: string
  canBack: boolean
  canForward: boolean
  loading: boolean
  prompt: BrowserPrompt | null
  refused: { seq: number; why: BrowserRefusal } | null
}

export type BrowserToolView = {
  /** The run whose browser it is: what the backend knows it by. */
  runId: string
  url: string
  title: string
  action: string
  screenshot: string | null
  tabs: BrowserToolTab[]
  updatedAt: number
  /** When the live view last delivered a frame; 0 before the first. */
  frameAt: number
  /** Missing until the backend has said it. */
  window?: BrowserToolWindow
}

/** How long after its last frame or action the view still reads as live. */
export const LIVE_WINDOW_MS = 5000

export const isLive = (view: BrowserToolView, now: number): boolean =>
  now - Math.max(view.frameAt, view.updatedAt) < LIVE_WINDOW_MS

const MAX_TABS = 8

function cleanTabs(raw: unknown): BrowserToolTab[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, MAX_TABS)
    .map((t) => {
      const o = (t ?? {}) as Partial<BrowserToolTab>
      return { id: clip(o.id, 12), title: clip(o.title, 80), active: o.active === true }
    })
    .filter((t) => t.id)
}

/** The longest address the backend sends. */
const MAX_ADDRESS = 2048

function cleanWindow(raw: unknown): BrowserToolWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Partial<BrowserToolWindow>
  return {
    control: w.control === 'user' ? 'user' : 'flint',
    waiting: w.waiting === true,
    tabs: cleanTabs(w.tabs),
    address: clip(w.address, MAX_ADDRESS),
    canBack: w.canBack === true,
    canForward: w.canForward === true,
    loading: w.loading === true,
    prompt: w.prompt ?? null,
    refused: w.refused ?? null,
  }
}

/** The backend caps the picture at about 300 KiB of JPEG; refuse more here too. */
const MAX_SCREENSHOT_CHARS = 450_000
const MAX_FIELD = 400

const clip = (s: unknown, n = MAX_FIELD): string =>
  typeof s === 'string' ? s.slice(0, n) : ''

function safeShot(s: unknown): string | null {
  return typeof s === 'string' &&
    s.startsWith('data:image/jpeg;base64,') &&
    s.length <= MAX_SCREENSHOT_CHARS
    ? s
    : null
}

type ListenFn = (
  event: string,
  handler: (e: { payload: unknown }) => void
) => Promise<() => void>

const defaultListen: ListenFn = async (event, handler) => {
  const { listen } = await import('@tauri-apps/api/event')
  return listen(event, handler as never)
}

type Deps = {
  listen?: ListenFn
  /**
   * Told the conversations whose browser this window shows; answers with those
   * that have one open.
   */
  watch?: (sessions: string[]) => Promise<string[]>
  /** Whether the user has the in-app preview on. */
  enabled?: () => boolean
  now?: () => number
}

type MirrorState = {
  /** The agent's browser as last reported, per conversation or session. */
  byId: Record<string, BrowserToolView>
  apply: (activity: unknown, now?: number) => void
  clear: (sessionId?: string) => void
  /**
   * Start listening for the agent's browser notices (a few short strings; no
   * picture is taken for them). Returns the function that stops listening. A
   * no-op when the user has turned the in-app preview off.
   */
  attach: (deps?: Deps) => Promise<() => void>
  /**
   * Tell the backend a panel is showing the agent's browser of a conversation, so
   * it takes the pictures the panel displays, and does not remind the user of a
   * browser they are looking at. Counted: several panels may show the same one.
   * Returns the release function. A no-op when the in-app preview is off.
   */
  watch: (sessionId: string, deps?: Pick<Deps, 'watch' | 'enabled'>) => () => void
}

const defaultWatch = (sessions: string[]) =>
  invokeCommand<string[]>('browser_tool_watch', { sessions })

/** The conversations whose browser a panel shows now, once for each panel. */
let shown: string[] = []

export const useBrowserToolMirror = create<MirrorState>()((set, get) => ({
  byId: {},
  apply: (raw, now = Date.now()) => {
    if (!raw || typeof raw !== 'object') return
    const a = raw as Partial<BrowserToolActivity>
    const id = clip(a.sessionId, 200)
    if (!id) return
    if (a.kind === 'closed') {
      get().clear(id)
      return
    }
    if (a.kind === 'frame') {
      // The live view: a picture and nothing else. Without a view yet (the open
      // notice has not arrived) there is nothing to put it on.
      const shot = safeShot(a.screenshot)
      if (!shot) return
      set((s) => {
        const prev = s.byId[id]
        return prev ? { byId: { ...s.byId, [id]: { ...prev, screenshot: shot, frameAt: now } } } : s
      })
      return
    }
    const runId = clip(a.runId, 200)
    if (a.kind === 'state') {
      // Can come before the first action is done: the browser is there, and blank.
      const window = cleanWindow(a.state)
      if (!window) return
      set((s) => {
        const prev = s.byId[id]
        // Another run's browser of the same conversation: its picture is not this one's.
        const same = prev?.runId === runId
        return {
          byId: {
            ...s.byId,
            [id]: {
              url: '',
              title: '',
              action: '',
              screenshot: null,
              tabs: [],
              updatedAt: now,
              frameAt: 0,
              ...(same ? prev : {}),
              runId,
              window,
            },
          },
        }
      })
      return
    }
    set((s) => {
      const prev = s.byId[id]
      const shot = safeShot(a.screenshot)
      return {
        byId: {
          ...s.byId,
          [id]: {
            runId,
            url: clip(a.url, 300) || prev?.url || '',
            title: clip(a.title, 200) || prev?.title || '',
            action: clip(a.action, 200),
            // A looking action sends no new picture: keep the last one.
            screenshot: shot ?? prev?.screenshot ?? null,
            tabs: Array.isArray(a.tabs) ? cleanTabs(a.tabs) : (prev?.tabs ?? []).length > 1 && a.kind !== 'open' ? prev.tabs : [],
            updatedAt: now,
            frameAt: prev?.frameAt ?? 0,
            window: prev?.runId === runId ? prev.window : undefined,
          },
        },
      }
    })
  },
  clear: (sessionId) =>
    set((s) => {
      if (!sessionId) return { byId: {} }
      if (!(sessionId in s.byId)) return s
      const byId = { ...s.byId }
      delete byId[sessionId]
      return { byId }
    }),
  attach: async (deps = {}) => {
    const enabled = deps.enabled ?? (() => useWebPreviewSettings.getState().interceptLinks)
    if (!enabled()) return () => undefined
    let unlisten: (() => void) | undefined
    try {
      unlisten = await (deps.listen ?? defaultListen)(BROWSER_TOOL_EVENT, (e) =>
        get().apply(e.payload, deps.now?.())
      )
    } catch {
      // Not in the desktop app, or the backend is older: there is nothing to mirror.
    }
    return () => unlisten?.()
  },
  watch: (sessionId, deps = {}) => {
    const enabled = deps.enabled ?? (() => useWebPreviewSettings.getState().interceptLinks)
    if (!enabled()) return () => undefined
    const tell = deps.watch ?? defaultWatch
    const change = (next: string[]) => {
      const [before, now] = [new Set(shown), new Set(next)]
      shown = next
      if (before.size === now.size && [...now].every((id) => before.has(id))) return
      const asked = Date.now()
      void Promise.resolve()
        .then(() => tell([...now]))
        .then((open) => {
          // A browser that was closed while no panel was there to hear of it.
          if (now.size === 0 || !Array.isArray(open)) return
          for (const [id, view] of Object.entries(get().byId)) {
            if (!open.includes(id) && view.updatedAt < asked) get().clear(id)
          }
        })
        .catch(() => undefined)
    }
    change([...shown, sessionId])
    let released = false
    return () => {
      if (released) return
      released = true
      const at = shown.indexOf(sessionId)
      change(shown.filter((_, i) => i !== at))
    }
  },
}))

/** Listen for the agent's browser notices while the caller is mounted. */
export function useBrowserToolMirrorListening(): void {
  useEffect(() => {
    let detach: (() => void) | undefined
    let cancelled = false
    void useBrowserToolMirror
      .getState()
      .attach()
      .then((d) => {
        if (cancelled) d()
        else detach = d
      })
    return () => {
      cancelled = true
      detach?.()
    }
  }, [])
}

/**
 * Ask the backend for the pictures and the live view of a conversation's browser
 * while a panel shows it (see `watch`); nothing runs when nothing shows.
 */
export function useBrowserToolWatching(sessionId: string | null | undefined): void {
  useEffect(() => (sessionId ? useBrowserToolMirror.getState().watch(sessionId) : undefined), [sessionId])
}
