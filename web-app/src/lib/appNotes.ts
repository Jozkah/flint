/**
 * Notes the app writes to the model in the user's place: to go on after a reply
 * was cut off, what became of a job, a hint after a batch of tools. They carry
 * the user's role because not every service takes another one there, but the
 * user asked for nothing in them. Whatever looks for the user's request passes
 * over them.
 */

/** The metadata such a message carries. */
export const APP_NOTE = { appNote: true } as const

/** How the notes began that were saved before they carried it. */
const SAYS_SO = /^Note from Flint \(not typed by the user/

type Message = { role: string; metadata?: unknown; parts?: ReadonlyArray<unknown> }

export function isAppNote(message: Message): boolean {
  if (message.role !== 'user') return false
  if ((message.metadata as { appNote?: boolean } | undefined)?.appNote) return true
  const first = message.parts?.[0] as { type?: string; text?: unknown } | undefined
  return first?.type === 'text' && typeof first.text === 'string' && SAYS_SO.test(first.text)
}

/**
 * The messages in which the user asked for something. A request that was folded
 * away is found in the summary, which carries it on word for word: it is the
 * same request still, and the only thing in there that the user said.
 */
export function userRequests<M extends Message>(messages: readonly M[]): M[] {
  return messages.flatMap((message) => {
    if (message.role !== 'user' || isAppNote(message)) return []
    const summary = message.metadata as
      | { compaction?: unknown; latestRequest?: string; requestId?: string }
      | undefined
    if (!summary?.compaction) return [message]
    const { latestRequest: text, requestId } = summary
    if (!text) return []
    const id = requestId ? { id: requestId } : {}
    return [{ ...message, ...id, metadata: undefined, parts: [{ type: 'text', text }] }]
  })
}
