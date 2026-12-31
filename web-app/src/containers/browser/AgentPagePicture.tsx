import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react'
import { AgentPagePrompt } from './AgentPagePrompt'
import { CornerNote } from './CornerNote'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useBrowserToolMirror } from '@/hooks/useBrowserToolMirror'
import { createInputQueue, modifiers, pointOnPicture, type BrowserInput } from '@/lib/browserInput'
import {
  actInAgentBrowser,
  sendAgentBrowserInput,
  type BrowserAction,
  type BrowserRefusal,
} from '@/lib/browserTakeover'
import { isMac } from '@/lib/shortcuts'

/** The latest picture of the page. On its own, as it changes many times a second. */
function Picture({ sessionId, onAspect }: { sessionId: string; onAspect: (aspect: number) => void }) {
  const { t } = useTranslation()
  const picture = useBrowserToolMirror((s) => s.byId[sessionId]?.screenshot)
  if (!picture) {
    return (
      <p className="grid size-full place-items-center p-4 text-center text-xs text-muted-foreground">
        {t('common:browserToolMirror.waiting')}
      </p>
    )
  }
  return (
    <img
      data-testid="agent-page"
      alt={t('common:browserToolMirror.screenshotAlt')}
      src={picture}
      draggable={false}
      onLoad={(e) => {
        const { naturalWidth: w, naturalHeight: h } = e.currentTarget
        if (w > 0 && h > 0) onAspect(w / h)
      }}
      className="absolute inset-0 size-full object-contain object-top select-none"
    />
  )
}

/**
 * The page in Flint's own browser, as a picture: it is never loaded here. While
 * the user has control, what they do on the picture goes to that browser, and
 * what the page asks of them is shown over it.
 *
 * A text field without a face lies over the picture and has the focus, so the
 * keyboard, an input method and pasting work the way they do in any field; what
 * arrives in it is passed on and taken out again at once. F6 leaves the page,
 * as it does in a browser, so nobody is caught in it.
 */
export function AgentPagePicture({
  sessionId,
  run,
  hands,
  onAspect,
  onLeave,
  onAddress,
  onNewTab,
  onRefused,
}: {
  sessionId: string
  /** The run whose browser it is (the backend's key). */
  run: string
  /** The user has control. */
  hands: boolean
  /** The page's width over its height, once a picture has said it. */
  onAspect: (aspect: number) => void
  onLeave: () => void
  onAddress: () => void
  onNewTab: () => void
  onRefused: (why: BrowserRefusal) => void
}) {
  const aspect = useRef(0)
  const field = useRef<HTMLTextAreaElement>(null)
  const learn = useCallback(
    (is: number) => {
      if (Math.abs(is - aspect.current) < 0.002) return
      aspect.current = is
      onAspect(is)
    },
    [onAspect]
  )
  return (
    <>
      <Picture sessionId={sessionId} onAspect={learn} />
      {hands && (
        <>
          <Hands
            run={run}
            field={field}
            aspect={aspect}
            onLeave={onLeave}
            onAddress={onAddress}
            onNewTab={onNewTab}
            onRefused={onRefused}
          />
          <AgentPagePrompt
            sessionId={sessionId}
            run={run}
            onAnswered={() => field.current?.focus()}
            onRefused={onRefused}
          />
        </>
      )}
    </>
  )
}

const BUTTON_GAP_MS = 500

function Hands({
  run,
  field,
  aspect,
  onLeave,
  onAddress,
  onNewTab,
  onRefused,
}: {
  run: string
  field: RefObject<HTMLTextAreaElement | null>
  aspect: RefObject<number>
  onLeave: () => void
  onAddress: () => void
  onNewTab: () => void
  onRefused: (why: BrowserRefusal) => void
}) {
  const { t } = useTranslation()
  const refused = useRef(onRefused)
  refused.current = onRefused
  const queue = useMemo(
    () =>
      createInputQueue(
        (events) => sendAgentBrowserInput(run, events),
        (why) => refused.current(why as BrowserRefusal)
      ),
    [run]
  )
  const act = useCallback(
    (action: BrowserAction) =>
      actInAgentBrowser(run, action).catch((why) => {
        refused.current(why as BrowserRefusal)
        return null
      }),
    [run]
  )
  useWheel(field, aspect, queue.push)
  const mouse = useMouse(field, aspect, queue.push)
  const keys = useKeys({ field, push: queue.push, act, onLeave, onAddress, onNewTab })
  const hintId = useId()
  // Shown to whoever comes in with the keyboard, until they use it.
  const [hint, setHint] = useState(false)
  const byMouse = useRef(false)
  return (
    <>
      <textarea
        ref={field}
        data-testid="agent-page-hands"
        aria-label={t('common:browserToolMirror.screenshotAlt')}
        aria-describedby={hintId}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        className="peer absolute inset-0 size-full cursor-default resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent caret-transparent outline-hidden selection:bg-transparent"
        {...mouse}
        {...keys}
        onPointerDown={(e) => {
          setHint(false)
          byMouse.current = true
          mouse.onPointerDown(e)
          byMouse.current = false
        }}
        onFocus={() => setHint(!byMouse.current)}
        onBlur={() => {
          setHint(false)
          keys.onBlur()
        }}
        onKeyDownCapture={() => setHint(false)}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 peer-focus-visible:shadow-[inset_0_0_0_2px_var(--info)]"
      />
      <span id={hintId} className="sr-only">
        {t('browser-agent:window.keysHint')}
      </span>
      {hint && (
        <CornerNote aria-hidden data-testid="agent-page-hint">
          {t('browser-agent:window.keysHint')}
        </CornerNote>
      )}
    </>
  )
}

/** React listens to the wheel without the right to stop the app from scrolling along. */
function useWheel(
  field: RefObject<HTMLElement | null>,
  aspect: RefObject<number>,
  push: (e: BrowserInput) => void
) {
  useEffect(() => {
    const el = field.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      // Lines and pages, which some mice report, in pixels.
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 600 : 1
      push({
        type: 'wheel',
        ...pointOnPicture(el.getBoundingClientRect(), aspect.current, e),
        dx: e.deltaX * unit,
        dy: e.deltaY * unit,
        mods: modifiers(e),
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [field, aspect, push])
}

function useMouse(
  field: RefObject<HTMLElement | null>,
  aspect: RefObject<number>,
  push: (e: BrowserInput) => void
) {
  const at = (e: React.PointerEvent<HTMLElement>) =>
    pointOnPicture(e.currentTarget.getBoundingClientRect(), aspect.current, e)
  const last = useRef({ time: 0, x: 0, y: 0, button: -1, clicks: 0 })
  const press = (type: 'down' | 'up') => (e: React.PointerEvent<HTMLElement>) => {
    const el = e.currentTarget
    // The field must not place its own cursor or start a selection.
    e.preventDefault()
    if (type === 'down') {
      field.current?.focus({ preventScroll: true })
      // So a drag that leaves the picture still ends in the page.
      try {
        el.setPointerCapture?.(e.pointerId)
      } catch {
        // Without it the drag ends at the edge.
      }
      const l = last.current
      const again =
        e.button === l.button &&
        e.timeStamp - l.time < BUTTON_GAP_MS &&
        Math.hypot(e.clientX - l.x, e.clientY - l.y) < 5
      last.current = {
        time: e.timeStamp,
        x: e.clientX,
        y: e.clientY,
        button: e.button,
        clicks: again ? (l.clicks % 3) + 1 : 1,
      }
    }
    push({ type, ...at(e), button: e.button, clicks: last.current.clicks, mods: modifiers(e) })
  }
  return {
    onPointerDown: press('down'),
    onPointerUp: press('up'),
    // Taken away in the middle of a drag, which would go on in the page.
    onPointerCancel: press('up'),
    onPointerMove: (e: React.PointerEvent<HTMLElement>) =>
      push({ type: 'move', ...at(e), buttons: e.buttons, mods: modifiers(e) }),
    // The click itself is over once it was passed on.
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    onDragOver: (e: React.DragEvent) => e.preventDefault(),
    onDrop: (e: React.DragEvent) => e.preventDefault(),
  }
}

/** Keys that type nothing by themselves and are the page's to use. */
const TYPES: Record<string, string> = { Enter: '\r', Tab: '\t' }

function useKeys({
  field,
  push,
  act,
  onLeave,
  onAddress,
  onNewTab,
}: {
  field: RefObject<HTMLTextAreaElement | null>
  push: (e: BrowserInput) => void
  act: (action: BrowserAction) => Promise<string | null>
  onLeave: () => void
  onAddress: () => void
  onNewTab: () => void
}) {
  // The key whose character is on its way into the field.
  const pressed = useRef<{ key: string; code: string; vk: number; repeat: boolean; mods: number } | null>(null)
  // The keys the page takes to be down. One let go of somewhere else would stay so.
  const down = useRef(new Map<string, { key: string; code: string; vk: number }>())
  const pushDown = (e: Extract<BrowserInput, { type: 'keyDown' }>) => {
    down.current.set(e.code || e.key, { key: e.key, code: e.code, vk: e.vk })
    push(e)
  }

  /** What the window itself does with a key, like any browser's. */
  const windowKey = (e: React.KeyboardEvent): (() => void) | null => {
    const command = isMac ? e.metaKey : e.ctrlKey
    const key = e.key.toLowerCase()
    if (key === 'f6') return onLeave
    if (key === 'f5' || (command && key === 'r')) return () => void act({ type: 'reload' })
    if ((command && key === 'l') || (e.altKey && key === 'd')) return onAddress
    if (command && !e.shiftKey && key === 't') return onNewTab
    if (e.altKey && key === 'arrowleft') return () => void act({ type: 'back' })
    if (e.altKey && key === 'arrowright') return () => void act({ type: 'forward' })
    if (command && !e.shiftKey && !e.altKey && (key === 'c' || key === 'x')) {
      return () =>
        void act({ type: 'copy', cut: key === 'x' }).then((text) => {
          if (text) void navigator.clipboard?.writeText(text).catch(() => {})
        })
    }
    return null
  }

  const take = () => {
    const el = field.current
    const text = el?.value ?? ''
    if (el) el.value = ''
    return text
  }

  return {
    onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // The app's own shortcuts are not meant while somebody types into a page.
      e.stopPropagation()
      pressed.current = null
      // An input method is at work; its text arrives when it is done. The key
      // that ends it can come after that, and says so only by its code (229).
      if (e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229) return
      const own = windowKey(e)
      if (own) {
        e.preventDefault()
        own()
        return
      }
      const key = { key: e.key, code: e.code, vk: e.keyCode, repeat: e.repeat, mods: modifiers(e) }
      const altGraph = e.getModifierState?.('AltGraph')
      // Alt with a letter is one for the page, except on a Mac, where it types.
      // Not with the number pad, which spells out a character that way.
      const alt = e.altKey && !isMac && !e.code.startsWith('Numpad')
      const shortcut = (e.ctrlKey || e.metaKey || alt) && !altGraph
      // Pasting: the field gets the text, and passes it on (`onPaste`).
      if (shortcut && !e.altKey && e.key.toLowerCase() === 'v') return
      if (!shortcut && ([...e.key].length === 1 || e.key === 'Dead')) {
        // Let the field work out the character: only there do dead keys, AltGr
        // and other layouts come out right.
        pressed.current = altGraph ? { ...key, mods: 0 } : key
        return
      }
      e.preventDefault()
      const text = shortcut ? undefined : TYPES[e.key]
      pushDown({ type: 'keyDown', ...key, ...(text ? { text } : {}) })
    },
    onKeyUp: (e: React.KeyboardEvent) => {
      e.stopPropagation()
      down.current.delete(e.code || e.key)
      push({ type: 'keyUp', key: e.key, code: e.code, vk: e.keyCode, mods: modifiers(e) })
    },
    onBlur: () => {
      for (const key of down.current.values()) push({ type: 'keyUp', ...key, mods: 0 })
      down.current.clear()
    },
    onInput: (e: React.FormEvent<HTMLTextAreaElement>) => {
      if ((e.nativeEvent as InputEvent).isComposing) return
      const text = take()
      const key = pressed.current
      pressed.current = null
      if (!text) return
      if (key && [...text].length === 1) pushDown({ type: 'keyDown', ...key, key: text, text })
      else push({ type: 'text', text })
    },
    onCompositionEnd: () => {
      const text = take()
      if (text) push({ type: 'text', text })
    },
    onPaste: (e: React.ClipboardEvent) => {
      e.preventDefault()
      const text = e.clipboardData.getData('text/plain')
      if (text) push({ type: 'text', text })
    },
  }
}
