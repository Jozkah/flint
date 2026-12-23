import type { UIMessage } from 'ai'

/**
 * A row that only marks a point in the conversation: it was compacted here, or
 * another session stopped the run here. It has no author and holds no reply,
 * so nothing may judge it as one that came back empty.
 */
export function isMarkerRow(message: UIMessage): boolean {
  return (
    message.parts.length > 0 &&
    message.parts.every(
      ({ type }) => type === 'data-compaction' || type === 'data-session-stop'
    )
  )
}

const steeredTheRun = (message: UIMessage): boolean =>
  (message.metadata as { steered?: boolean } | undefined)?.steered === true

/**
 * Whether the run that wrote the row at `index` went on below it: it compacted
 * its history, or the user steered it, and it writes on in a new message. The
 * row ends without a reply then, but the run did not. While the run works this
 * holds before it has written anything below, too.
 */
export function runGoesOnBelow(
  messages: UIMessage[],
  index: number,
  running: boolean
): boolean {
  if (messages[index].role !== 'assistant') return false
  let next = index + 1
  while (
    next < messages.length &&
    (isMarkerRow(messages[next]) || steeredTheRun(messages[next]))
  )
    next += 1
  if (next === index + 1) return false
  return next < messages.length ? messages[next].role === 'assistant' : running
}
