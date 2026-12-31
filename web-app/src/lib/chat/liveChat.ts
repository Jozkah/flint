/**
 * What is asked of a chat by its id alone, whichever view shows it, or none.
 *
 * A turn lives on the chat's session (see `ChatTurn`), so it goes on while the
 * person looks at something else: the reply, the tool it runs and the question
 * it asked are there when they come back.
 */
import { closeBrowserSession } from '@/lib/browserTool'
import { useAppState } from '@/hooks/useAppState'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'
import { isSessionBusy, useChatSessions } from '@/stores/chat-session-store'

/** How long a chat stays idle before its agent browser is closed. */
export const BROWSER_IDLE_CLOSE_MS = 3000

/** Whether a turn is under way: a reply, a tool, or a question it asked. */
export function chatIsWorking(threadId: string): boolean {
  return (
    isSessionBusy(useChatSessions.getState().sessions[threadId]) ||
    !!useAppState.getState().busyThreads[threadId]
  )
}

/** Chats left while they worked, each with what stops watching for its end. */
const leftWorking = new Map<string, () => void>()

/**
 * Closes the agent browser of a chat nobody is looking at once the chat has
 * been idle for a moment: between a tool's result and the request that carries
 * it, a turn looks finished for an instant.
 */
function closeBrowserWhenDone(threadId: string): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let idle = false
  const check = () => {
    if (idle === !chatIsWorking(threadId)) return
    idle = !idle
    clearTimeout(timer)
    if (!idle) return
    timer = setTimeout(() => {
      stopWatching()
      void closeBrowserSession(threadId, true)
    }, BROWSER_IDLE_CLOSE_MS)
  }
  const unsubscribe = [
    useChatSessions.subscribe(check),
    useAppState.subscribe(check),
  ]
  const stopWatching = () => {
    clearTimeout(timer)
    unsubscribe.forEach((stop) => stop())
    leftWorking.delete(threadId)
  }
  leftWorking.set(threadId, stopWatching)
}

/**
 * A view shows this chat; returns what to call when it no longer does.
 *
 * Leaving stops nothing. An idle chat's leftovers go at once: its agent
 * browser, and the live details of its tool cards (timings, output, diffs),
 * which are looked up by call id and could otherwise turn up on another chat's
 * card. A working chat keeps them, since nobody has seen them yet.
 */
export function chatShown(threadId: string): () => void {
  leftWorking.get(threadId)?.()
  return () => {
    if (chatIsWorking(threadId)) {
      closeBrowserWhenDone(threadId)
      return
    }
    void closeBrowserSession(threadId, true)
    const { owners, forget } = useToolCallRuntime.getState()
    forget(Object.keys(owners).filter((id) => owners[id] === threadId))
  }
}
