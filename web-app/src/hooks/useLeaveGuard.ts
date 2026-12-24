import { useEffect } from 'react'
import { useAppState } from '@/hooks/useAppState'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { isPlatformTauri } from '@/lib/platform/utils'
import { useRoomsStore } from '@/lib/rooms/store'

/**
 * Ask before the page is reloaded or closed while a Cowork run is live. A
 * reload ends the run's work in this window, and the person would find out only
 * when they look back. The browser words the question itself; the page can
 * only ask for it.
 */
export function shouldWarnBeforeLeaving(runCount: number): boolean {
  return runCount > 0
}

/** F5 and Ctrl+R (Cmd+R), with or without Ctrl or Shift. */
const reloads = (e: KeyboardEvent): boolean =>
  e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')

/** Whether a reload now would end a run, a chat reply or a room's discussion. */
const isWorking = (): boolean => {
  const { busyThreads, currentStreamThreadId } = useAppState.getState()
  return (
    Object.keys(useCoworkRun.getState().runs).length > 0 ||
    Object.keys(busyThreads).length > 0 ||
    currentStreamThreadId !== undefined ||
    useRoomsStore.getState().runningRoomIds.length > 0
  )
}

/**
 * In the desktop app the question above is never put (`lib.rs`,
 * `suppress_beforeunload_dialog`), and the webview still reloads on these keys.
 * There they do nothing while something is running.
 */
function useNoReloadKeyWhileWorking(): void {
  useEffect(() => {
    if (!isPlatformTauri()) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (reloads(event) && isWorking()) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}

export function useLeaveGuard(): void {
  useNoReloadKeyWhileWorking()
  const runCount = useCoworkRun((s) => Object.keys(s.runs).length)
  const warn = shouldWarnBeforeLeaving(runCount)
  useEffect(() => {
    if (!warn) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      // Older engines read the return value instead of the call above.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [warn])
}
