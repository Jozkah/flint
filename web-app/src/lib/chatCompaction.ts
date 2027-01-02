import type { UIMessage } from 'ai'
import { useThreads } from '@/hooks/useThreads'
import { summaryMessage, type CompactionRecord } from '@/lib/compaction'

/**
 * Chat's compaction in force, kept with the thread (`thread.metadata.compaction`)
 * so a restart reuses the summary instead of writing it again.
 *
 * Chat sends the whole stored conversation on every request; the summary
 * stands in for everything before `boundaryId`, the first message it did not
 * fold.
 */
export type ChatCompactionState = {
  record: CompactionRecord
  boundaryId: string
  latestRequest: string | null
  /** What the conversation began with; absent in one stored by an older version. */
  firstRequest?: string
}

/** Threads with no stored record (a temporary chat that is not saved). */
const unsaved = new Map<string, ChatCompactionState>()

function valid(value: unknown): ChatCompactionState | null {
  const v = value as Partial<ChatCompactionState> | null | undefined
  if (
    !v ||
    typeof v.boundaryId !== 'string' ||
    !v.record ||
    typeof v.record.summary !== 'string' ||
    typeof v.record.summarizedCount !== 'number'
  ) {
    return null
  }
  return {
    record: v.record,
    boundaryId: v.boundaryId,
    latestRequest: typeof v.latestRequest === 'string' ? v.latestRequest : null,
    ...(typeof v.firstRequest === 'string' ? { firstRequest: v.firstRequest } : {}),
  }
}

export function readChatCompaction(threadId: string): ChatCompactionState | null {
  const thread = useThreads.getState().threads[threadId]
  if (!thread) return unsaved.get(threadId) ?? null
  return valid(thread.metadata?.compaction)
}

export function writeChatCompaction(
  threadId: string,
  state: ChatCompactionState | null
): void {
  const store = useThreads.getState()
  const thread = store.threads[threadId]
  if (!thread) {
    if (state) unsaved.set(threadId, state)
    else unsaved.delete(threadId)
    return
  }
  const metadata = { ...(thread.metadata ?? {}) }
  if (state) metadata.compaction = state
  else delete metadata.compaction
  store.updateThread(threadId, { metadata })
}

/**
 * The history a request sends with the compaction in force applied. `stale`
 * when the boundary message is gone (edited or deleted): the summary no longer
 * describes what precedes it and should be forgotten.
 */
export function applyChatCompaction(
  messages: UIMessage[],
  state: ChatCompactionState | null
): { history: UIMessage[]; stale: boolean } {
  if (!state) return { history: messages, stale: false }
  // A reply is sent step by step once it has several (`splitAssistantToolWaves`),
  // and it may have got its second only since.
  const at = messages.findIndex(
    (m) => m.id === state.boundaryId || m.id === `${state.boundaryId}_w0`
  )
  if (at < 0) return { history: messages, stale: true }
  if (at === 0) return { history: messages, stale: false }
  return {
    history: [
      ...messages.slice(0, at).filter((m) => m.role === 'system'),
      summaryMessage(state.record, state.latestRequest, undefined, state.firstRequest),
      ...messages.slice(at),
    ],
    stale: false,
  }
}

/** Whether the summary ends in front of `message`, or of one of its steps. */
export function endsAt(state: ChatCompactionState, message: UIMessage): boolean {
  return (
    state.boundaryId === message.id ||
    state.boundaryId.startsWith(`${message.id}_w`)
  )
}

/** The state to keep after a compaction produced `messages`. */
export function stateAfter(
  messages: UIMessage[],
  record: CompactionRecord,
  latestRequest: string | null
): ChatCompactionState | null {
  const at = messages.findIndex(
    (m) => (m.metadata as { compaction?: unknown } | undefined)?.compaction
  )
  const boundary = at >= 0 ? messages[at + 1] : undefined
  if (!boundary) return null
  const { firstRequest } = messages[at].metadata as { firstRequest?: string }
  return {
    record,
    boundaryId: boundary.id,
    latestRequest,
    ...(firstRequest ? { firstRequest } : {}),
  }
}

/**
 * `messageId` is being deleted from `messages`. A summary that covers it still
 * tells of it, word for word if the conversation began with it, so it goes too.
 */
export function forgetWithMessage(
  threadId: string,
  messages: readonly UIMessage[],
  messageId: string
): void {
  const state = readChatCompaction(threadId)
  if (!state) return
  const deleted = messages.findIndex((message) => message.id === messageId)
  // It may have been made of another version of the conversation, which has the
  // message too.
  const boundary = messages.findIndex((message) => endsAt(state, message))
  if (deleted >= 0 && (boundary < 0 || deleted < boundary)) writeChatCompaction(threadId, null)
}

/**
 * Manual compaction from the composer (`/compact`): the open conversation
 * registers how to compact itself, and the composer asks by thread id.
 */
type Compactor = (focus?: string) => Promise<string | void>
const compactors = new Map<string, Compactor>()

export function registerChatCompactor(threadId: string, fn: Compactor): () => void {
  compactors.set(threadId, fn)
  return () => {
    if (compactors.get(threadId) === fn) compactors.delete(threadId)
  }
}

export function requestChatCompaction(
  threadId: string,
  focus?: string,
  /** Told in words how it ended, as the open conversation says it. */
  onEnd?: (outcome: string) => void
): boolean {
  const fn = compactors.get(threadId)
  if (!fn) return false
  void fn(focus).then((outcome) => outcome && onEnd?.(outcome))
  return true
}

/** Whether the chat is open on the desktop, so a compaction can run now. */
export function canCompactChat(threadId: string): boolean {
  return compactors.has(threadId)
}

/**
 * `/btw`: the open conversation registers how to answer a side question from a
 * snapshot of itself, and the composer asks by thread id.
 */
type SideAsker = (question: string) => Promise<void>
const sideAskers = new Map<string, SideAsker>()

export function registerChatSideQuestion(
  threadId: string,
  fn: SideAsker
): () => void {
  sideAskers.set(threadId, fn)
  return () => {
    if (sideAskers.get(threadId) === fn) sideAskers.delete(threadId)
  }
}

export function requestChatSideQuestion(
  threadId: string,
  question: string
): boolean {
  const fn = sideAskers.get(threadId)
  if (!fn) return false
  void fn(question)
  return true
}
