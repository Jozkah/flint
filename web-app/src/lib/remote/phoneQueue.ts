// A queued message is sent by the view of its conversation, once that is idle.
// On the computer that is right: the queue of a conversation nobody looks at
// waits until the user is back. A phone's message has nobody there, and by the
// end of the reply the window may show something else, so its conversation is
// brought up again, as it is for a message sent to it.

import { useAppState } from '@/hooks/useAppState'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useThreads } from '@/hooks/useThreads'
import { useChatSessions } from '@/stores/chat-session-store'
import { useMessageQueue } from '@/stores/message-queue-store'
import { chatRunning } from './chatRuns'
import { composerFor } from './composer'

/** A reply's steps leave short gaps between them; the end is what lasts. */
const SETTLE_MS = 600

type Conversation = { kind: 'chat' | 'cowork'; id: string }

/** The conversations with a phone's message that is due and no view to send it. */
function waiting(): Conversation[] {
  const { queues } = useMessageQueue.getState()
  return Object.entries(queues).flatMap(([id, queue]): Conversation[] => {
    if (!queue.some((m) => m.phone && !m.held)) return []
    if (useThreads.getState().threads[id]) {
      return chatRunning(id) || composerFor('chat', id) ? [] : [{ kind: 'chat', id }]
    }
    if (!useCoworkSessions.getState().sessions.some((s) => s.id === id)) return []
    return useCoworkRun.getState().runs[id] || composerFor('cowork', id) ? [] : [{ kind: 'cowork', id }]
  })
}

/** Brings up each conversation whose phone message is due; returns the stop. */
export function sendPhoneQueues(bringUp: (kind: Conversation['kind'], id: string) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    timer = undefined
    waiting().forEach(({ kind, id }) => bringUp(kind, id))
  }
  const soon = () => {
    if (timer !== undefined) return
    if (Object.values(useMessageQueue.getState().queues).some((q) => q.some((m) => m.phone))) {
      timer = setTimeout(check, SETTLE_MS)
    }
  }
  const stops = [useMessageQueue, useAppState, useChatSessions, useCoworkRun].map((store) => store.subscribe(soon))
  return () => {
    clearTimeout(timer)
    stops.forEach((stop) => stop())
  }
}
