// Which chats are at work, by the desktop's own rule: a reply is being
// written, or its tools or documents are being worked on. `busyThreads` alone
// covers only the second half, so a plain reply never counted.

import { useAppState } from '@/hooks/useAppState'
import { useChatSessions } from '@/stores/chat-session-store'

/** A reply's steps leave short gaps between them; the end is what lasts. */
const SETTLE_MS = 600

export function chatRunning(id: string): boolean {
  return Boolean(
    useAppState.getState().busyThreads[id] || useChatSessions.getState().sessions[id]?.isStreaming
  )
}

export function runningChats(): Set<string> {
  const ids = [
    ...Object.keys(useAppState.getState().busyThreads),
    ...Object.keys(useChatSessions.getState().sessions),
  ]
  return new Set(ids.filter(chatRunning))
}

/** Tells when a chat starts and when its whole reply is over. */
export function watchChatRuns(on: { started?: (id: string) => void; finished: (id: string) => void }): () => void {
  const known = runningChats()
  const ending = new Map<string, ReturnType<typeof setTimeout>>()
  const check = () => {
    const now = runningChats()
    for (const id of now) {
      clearTimeout(ending.get(id))
      ending.delete(id)
      if (known.has(id)) continue
      known.add(id)
      on.started?.(id)
    }
    for (const id of known) {
      if (now.has(id) || ending.has(id)) continue
      ending.set(
        id,
        setTimeout(() => {
          ending.delete(id)
          known.delete(id)
          on.finished(id)
        }, SETTLE_MS)
      )
    }
  }
  const stops = [useAppState.subscribe(check), useChatSessions.subscribe(check)]
  return () => {
    stops.forEach((stop) => stop())
    ending.forEach((timer) => clearTimeout(timer))
  }
}
