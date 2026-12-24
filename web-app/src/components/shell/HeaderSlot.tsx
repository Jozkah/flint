/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

/** A view inside a page that a phone goes back from. */
export type PhoneSubview = { title: string; onBack: () => void }

/**
 * Pages put their context controls (title, actions) in the shell's top header
 * through `HeaderPage`, which portals into the element registered here.
 * Outside the shell (tests, the logs windows) there is no slot and
 * `HeaderPage` renders in place instead.
 */
const HeaderSlotContext = createContext<{
  slot: HTMLElement | null
  setSlot: (el: HTMLElement | null) => void
  /** Pages whose own menu holds the header's entries too. */
  menuOwners: number
  setMenuOwners: (update: (n: number) => number) => void
  subview: PhoneSubview | null
  setSubview: (view: PhoneSubview | null) => void
} | null>(null)

export function HeaderSlotProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [menuOwners, setMenuOwners] = useState(0)
  const [subview, setSubview] = useState<PhoneSubview | null>(null)
  const value = useMemo(
    () => ({ slot, setSlot, menuOwners, setMenuOwners, subview, setSubview }),
    [slot, menuOwners, subview]
  )
  return (
    <HeaderSlotContext.Provider value={value}>
      {children}
    </HeaderSlotContext.Provider>
  )
}

export function useHeaderSlot() {
  return useContext(HeaderSlotContext)
}

/**
 * A phone's header has one menu. A page with actions of its own says so here
 * and puts `HeaderMenuItems` under them; the header then leaves its menu out.
 */
export function useOwnHeaderMenu(owned: boolean) {
  const setMenuOwners = useContext(HeaderSlotContext)?.setMenuOwners
  useEffect(() => {
    if (!owned || !setMenuOwners) return
    setMenuOwners((n) => n + 1)
    return () => setMenuOwners((n) => n - 1)
  }, [owned, setMenuOwners])
}

/**
 * While a page shows one of its views alone (Cowork's output on a phone), the
 * header names that view and its first button goes back to the page.
 */
export function usePhoneSubview(title: string | null, onBack: () => void) {
  const setSubview = useContext(HeaderSlotContext)?.setSubview
  const latest = useRef(onBack)
  latest.current = onBack
  useEffect(() => {
    if (title === null || !setSubview) return
    setSubview({ title, onBack: () => latest.current() })
    return () => setSubview(null)
  }, [title, setSubview])
}

/**
 * Inside a split-view pane a page's context controls belong to the pane, not
 * the shell's header: with no slot, `HeaderPage` renders them in place.
 */
export function NoHeaderSlot({ children }: { children: ReactNode }) {
  return (
    <HeaderSlotContext.Provider value={null}>
      {children}
    </HeaderSlotContext.Provider>
  )
}

/**
 * `NoHeaderSlot` while `inPane`, the shell's slot otherwise. The provider is
 * always there, so turning split view on or off never remounts the page.
 */
export function PaneHeaderSlot({
  inPane,
  children,
}: {
  inPane: boolean
  children: ReactNode
}) {
  const parent = useContext(HeaderSlotContext)
  return (
    <HeaderSlotContext.Provider value={inPane ? null : parent}>
      {children}
    </HeaderSlotContext.Provider>
  )
}
