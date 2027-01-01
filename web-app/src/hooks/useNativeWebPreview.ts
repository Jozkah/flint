import { isMainWindow } from '@/lib/mainWindow'
import { isTauriBuild } from '@/lib/platform/tauriBuild'
import { useEffect, useRef, useState } from 'react'
import { invokeCommand } from '@/lib/backend'
import { listen } from '@tauri-apps/api/event'
import { useBrowserAgentPane } from '@/hooks/useBrowserAgentPane'
import { tabUrl, useWebPreview } from '@/hooks/useWebPreview'
import {
  NativeWebPreviewController,
  OVERLAY_SELECTOR,
  hasBlockingOverlay,
  toPhysicalBounds,
  type InvokeFn,
} from '@/lib/nativeWebPreview'

export type NativePreviewMode = 'pending' | 'native' | 'iframe'

const NAVIGATED_EVENT = 'web-preview://navigated'

type NavigatedPayload = {
  id: string
  url?: string | null
  title?: string | null
  loading?: boolean | null
}

// A second WebKitGTK view inside the main window can take the shared web
// process down on Linux, leaving the whole window grey. Linux uses the iframe.
// So does a chat window: the backend lays its views over the main window.
const nativeSupported = () =>
  isTauriBuild() && isMainWindow() && !(typeof IS_LINUX !== 'undefined' && IS_LINUX)

/**
 * Drives the native child webview of one preview tab, laid over `container`
 * (the tab's content box). Returns the render mode: `native` while the child
 * view is up, `iframe` when it is unavailable (web build, creation failed) so
 * the caller falls back to the sandboxed iframe, `pending` while it is being
 * created.
 */
export function useNativeWebPreview({
  id,
  enabled,
  url,
  reloadNonce,
  container,
  active = true,
  suspended = false,
  invokeFn = invokeCommand as InvokeFn,
}: {
  /** The tab's id, which names the webview. */
  id: string
  enabled: boolean
  url: string
  reloadNonce: number
  container: HTMLElement | null
  /** The tab is in front. Another one keeps its page, unseen. */
  active?: boolean
  /** Hide the native view (keeping the page) while something needs the screen. */
  suspended?: boolean
  invokeFn?: InvokeFn
}): NativePreviewMode {
  const suspendedRef = useRef(suspended)
  suspendedRef.current = suspended
  const [mode, setMode] = useState<NativePreviewMode>(() =>
    nativeSupported() ? 'pending' : 'iframe'
  )
  const ctrlRef = useRef<NativeWebPreviewController | null>(null)
  const lastNativeUrl = useRef<string>('')
  const ownNav = useRef(false)
  const inFlight = useRef(false)
  const urlRef = useRef(url)
  urlRef.current = url

  // A failed start falls back to the iframe for that page only. Closing the
  // preview or going to another page tries the native view again, so one
  // transient failure (the previous view still closing, say) does not leave
  // every later page in an iframe that most sites refuse to be framed in.
  const failedUrl = useRef<string | null>(null)
  useEffect(() => {
    if (!nativeSupported() || mode !== 'iframe') return
    if (!enabled || (failedUrl.current !== null && url !== failedUrl.current)) {
      failedUrl.current = null
      setMode('pending')
    }
  }, [enabled, url, mode])

  // Lifetime: one controller per tab that shows a page; closed on disable/unmount.
  useEffect(() => {
    if (!enabled || mode === 'iframe') return
    const ctrl = new NativeWebPreviewController(id, invokeFn)
    ctrlRef.current = ctrl
    return () => {
      ctrl.dispose()
      if (ctrlRef.current === ctrl) ctrlRef.current = null
      setMode((m) => (m === 'native' ? 'pending' : m))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, enabled, mode === 'iframe', invokeFn])

  // Create once a container is measurable.
  useEffect(() => {
    const ctrl = ctrlRef.current
    if (!enabled || !active || !container || !ctrl || ctrl.isCreated || mode !== 'pending') return
    const bounds = toPhysicalBounds(container.getBoundingClientRect(), window.devicePixelRatio || 1)
    if (!ctrl.isCreating) {
      lastNativeUrl.current = urlRef.current
      ownNav.current = true
    }
    const initialUrl = lastNativeUrl.current
    // Followed to its end whatever is in front by then: a view that came up
    // unnoticed would lie over the app for good.
    ctrl
      .create(initialUrl, bounds)
      .then(() => {
        if (ctrl.isCreated) setMode('native')
      })
      .catch((err) => {
        if (ctrlRef.current !== ctrl) return
        console.warn('Native web preview unavailable, using iframe:', err)
        failedUrl.current = initialUrl
        setMode('iframe')
      })
  }, [enabled, active, container, mode])

  // Store-driven navigation (address changes, back/forward in the toolbar).
  useEffect(() => {
    const ctrl = ctrlRef.current
    if (mode !== 'native' || !ctrl || !url || url === lastNativeUrl.current) return
    lastNativeUrl.current = url
    ownNav.current = true
    void ctrl.navigate(url).catch(() => {})
  }, [url, mode])

  useEffect(() => {
    if (reloadNonce === 0 || mode !== 'native') return
    void ctrlRef.current?.reload().catch(() => {})
  }, [reloadNonce, mode])

  // Page loads inside the native view update the address bar/history. Listening
  // from before the view is made: a quick page has said its name by the time the
  // view is reported to be there.
  useEffect(() => {
    if (!enabled || mode === 'iframe') return
    let unlisten: (() => void) | undefined
    let listening = true
    listen<NavigatedPayload>(NAVIGATED_EVENT, ({ payload }) => {
      if (payload.id !== id) return
      if (payload.title) useWebPreview.getState().setTitle(payload.title, id)
      if (!payload.url) return
      applyNavigated(payload.url, payload.loading !== false)
    })
      .then((u) => {
        if (listening) unlisten = u
        else u()
      })
      .catch(() => {})
    return () => {
      listening = false
      unlisten?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, enabled, mode === 'iframe'])

  function applyNavigated(navUrl: string, started: boolean) {
    const store = useWebPreview.getState()
    const tab = store.tabs.find((t) => t.id === id)
    // The tab was sent somewhere else while its view was being made: the view
    // goes there once it is up, and this page is not wanted any more.
    if (!ctrlRef.current?.isCreated && tabUrl(tab) !== lastNativeUrl.current) return
    lastNativeUrl.current = navUrl
    store.setLoading(started, id)
    if (started) {
      if (ownNav.current) store.replaceUrl(navUrl, id)
      else if (navUrl !== tabUrl(tab)) {
        // The page went on by itself, or somebody clicked in it: Flint while it
        // is driving, the user otherwise.
        const flint = useBrowserAgentPane.getState().active && tab?.byFlint === true
        store.navigate(navUrl, id, flint)
      }
      inFlight.current = true
    } else {
      if (inFlight.current || ownNav.current) store.replaceUrl(navUrl, id)
      inFlight.current = false
      ownNav.current = false
    }
  }

  // Keep bounds/visibility in sync: sample the box once per animation frame
  // (covers resize, split-pane drags, PIP moves, rail collapse, zoom/DPI via
  // devicePixelRatio) and watch the DOM for overlays.
  useEffect(() => {
    const ctrl = ctrlRef.current
    if (mode !== 'native' || !ctrl) return
    if (!container || !active) {
      ctrl.setVisible(false)
      return
    }
    let overlay = false
    let lastRect: DOMRect | null = null
    const recheckOverlay = () => {
      overlay = hasBlockingOverlay(document, container, lastRect)
    }
    const mo = new MutationObserver(recheckOverlay)
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state', 'role'],
    })
    let frame = 0
    const tick = () => {
      const rect = container.getBoundingClientRect()
      lastRect = rect
      // A popper wrapper mounts off-screen and moves into place by `style`
      // (not observed), so while any overlay is in the DOM re-test it each
      // frame; otherwise a menu opened over the page would be missed.
      if (document.querySelector(OVERLAY_SELECTOR)) recheckOverlay()
      else overlay = false
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        container.isConnected &&
        document.visibilityState !== 'hidden' &&
        !suspendedRef.current &&
        !overlay
      ctrl.setVisible(visible)
      if (visible) ctrl.setBounds(toPhysicalBounds(rect, window.devicePixelRatio || 1))
      frame = requestAnimationFrame(tick)
    }
    recheckOverlay()
    tick()
    return () => {
      cancelAnimationFrame(frame)
      mo.disconnect()
      ctrl.setVisible(false)
    }
  }, [mode, container, active])

  return mode
}
