// The computer's window shows one conversation, and what a phone asks of one
// goes through the view that shows it. Two requests at the same moment each
// switched the window, so the first waited for a view that never came. They
// take turns instead.

/** After this long the next one goes, whatever holds the window. */
const LONGEST_TURN_MS = 10_000

let last: Promise<unknown> = Promise.resolve()

/**
 * Runs `work` once nobody else needs the window. For what opens a conversation
 * and waits for its view, up to handing over what was asked. Never call it from
 * inside `work`: that would wait for itself.
 */
export function inWindowTurn<T>(work: () => T | Promise<T>): Promise<T> {
  const turn = last.then(work)
  const tooLong = last.then(() => new Promise<void>((resolve) => setTimeout(resolve, LONGEST_TURN_MS)))
  last = Promise.race([turn.catch(() => {}), tooLong])
  return turn
}
