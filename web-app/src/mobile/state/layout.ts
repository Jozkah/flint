// How much room the page has. The one place that decides it: the shell puts the
// answer on `.app` as a class, which wide.css scopes everything to.
import { useSyncExternalStore } from 'react'

/** On a `phone` the sidebar and the side panel slide over the page; a `tablet`
 * keeps the sidebar beside it, a `laptop` both. */
export type Layout = 'phone' | 'tablet' | 'laptop'

// Height keeps a phone on its side out. A tablet's keyboard can leave it just as
// low, but never as narrow.
const WIDE = '(min-width: 768px) and (min-height: 500px), (min-width: 1000px)'
const LAPTOP = '(min-width: 1180px)'

const matches = (query: string) =>
  typeof window !== 'undefined' && window.matchMedia?.(query)?.matches === true

export function layout(): Layout {
  if (!matches(WIDE)) return 'phone'
  return matches(LAPTOP) ? 'laptop' : 'tablet'
}

function subscribe(changed: () => void) {
  const queries = [WIDE, LAPTOP].map((query) => window.matchMedia?.(query))
  queries.forEach((q) => q?.addEventListener?.('change', changed))
  return () => queries.forEach((q) => q?.removeEventListener?.('change', changed))
}

export const useLayout = (): Layout => useSyncExternalStore(subscribe, layout, () => 'phone')
