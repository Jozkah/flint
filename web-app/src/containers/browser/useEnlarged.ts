import { useEffect, useRef, useState, type RefObject } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Whether a view the user wants large is shown so. It would cover a question
 * Flint asks them in the conversation (`asked`), so until that is answered it is
 * back in its place, unless they ask for the large one all the same. Returns
 * that, and what to call when they switch.
 */
export function useLarge(
  want: boolean,
  asked: boolean,
  onSwitch: (large: boolean) => void
): [large: boolean, enlarge: (large: boolean) => void] {
  const [insists, setInsists] = useState(false)
  if (insists && !asked) setInsists(false)
  return [
    want && (!asked || insists),
    (large) => {
      setInsists(large && asked)
      onSwitch(large)
    },
  ]
}

/**
 * A view shown large over the app behaves like a dialog: Tab stays inside it
 * and Escape brings it back, unless something in it had a use for the key.
 */
export function useEnlarged(
  view: RefObject<HTMLElement | null>,
  enlarged: boolean,
  onShrink: () => void
): void {
  const shrink = useRef(onShrink)
  shrink.current = onShrink
  useEffect(() => {
    if (!enlarged) return
    const onKeyDown = (e: KeyboardEvent) => {
      const root = view.current
      if (!root || e.defaultPrevented) return
      const inside = root.contains(document.activeElement)
      if (e.key === 'Escape') {
        // A menu or a dialog that lies over the view closes itself first.
        if (!inside && document.activeElement !== document.body) return
        e.preventDefault()
        shrink.current()
        return
      }
      if (e.key !== 'Tab') return
      // In a dialog over the view, which keeps Tab to itself.
      if (!inside && document.activeElement?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      const stops = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.tabIndex >= 0 && el.getClientRects().length > 0
      )
      const first = stops[0]
      const last = stops[stops.length - 1]
      if (!first) return
      const leaving = e.shiftKey ? document.activeElement === first : document.activeElement === last
      if (!inside || leaving) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enlarged, view])
}
