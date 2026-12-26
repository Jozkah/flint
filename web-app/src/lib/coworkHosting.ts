import { createContext, useContext, useEffect } from 'react'
import { create } from 'zustand'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'

/**
 * Which Cowork sessions a visible page is driving right now.
 *
 * A Cowork run is driven by the mounted page of its session (routes/cowork.tsx),
 * so the campaign run host must not mount a second copy of a page that is
 * already there: one writer per session id. Pages the host itself mounts are
 * marked by `HiddenHostContext` and are not counted.
 */
type HostingState = {
  counts: Record<string, number>
  /** The sessions of the pages that the host mounted: they can run, unseen. */
  hidden: Record<string, number>
  add: (sid: string, unseen?: boolean) => void
  remove: (sid: string, unseen?: boolean) => void
}

const counted = (counts: Record<string, number>, sid: string, by: number) => {
  const { [sid]: was = 0, ...rest } = counts
  return was + by > 0 ? { ...rest, [sid]: was + by } : rest
}

export const useHostedSessions = create<HostingState>()((set) => {
  const change = (sid: string, by: number, unseen?: boolean) =>
    set((s) =>
      unseen ? { hidden: counted(s.hidden, sid, by) } : { counts: counted(s.counts, sid, by) }
    )
  return {
    counts: {},
    hidden: {},
    add: (sid, unseen) => change(sid, 1, unseen),
    remove: (sid, unseen) => change(sid, -1, unseen),
  }
})

/** True inside the pages the campaign run host mounts. */
export const HiddenHostContext = createContext(false)

/** Called by CoworkPage with the session it shows (its pane's, else the current one). */
export function useRegisterHostedSession(paneSessionId?: string | null): void {
  const hidden = useContext(HiddenHostContext)
  const current = useCoworkSessions((s) => s.currentId)
  const sid = paneSessionId ?? current
  useEffect(() => {
    if (!sid) return
    useHostedSessions.getState().add(sid, hidden)
    return () => useHostedSessions.getState().remove(sid, hidden)
  }, [hidden, sid])
}
