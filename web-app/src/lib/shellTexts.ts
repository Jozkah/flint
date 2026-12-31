/** Trimmed as Rust trims: `String.prototype.trim` leaves U+0085 standing. */
const trimmed = (text: string) =>
  text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')

const fields = (input: unknown) => (input ?? {}) as Record<string, unknown>

/**
 * The text a `bash` call sends to a running job (`action: "write"`), if any,
 * whatever stands in `command`. What waits for it may be a shell, which runs
 * it. Read as the backend reads it (`written_input` in the agent tools plugin).
 */
export function writtenInput(input: unknown): string | undefined {
  const { action, input: text } = fields(input)
  if (typeof action !== 'string' || trimmed(action) !== 'write') return undefined
  return typeof text === 'string' && trimmed(text) ? text : undefined
}

/** Every text a `bash` call hands to a shell: its command, and what it sends to a running job. */
export function shellTexts(input: unknown): string[] {
  return [fields(input).command, writtenInput(input)].filter(
    (text): text is string => typeof text === 'string'
  )
}

/**
 * What an approval card shows for a call that sends text to a running job:
 * that text, below the command where one stands beside it, since which of the
 * two is used depends on whether the job is still known. Undefined for every
 * other call.
 */
export function shownWrittenInput(input: unknown): string | undefined {
  const text = writtenInput(input)
  const { command, job_id: job } = fields(input)
  if (text === undefined || typeof job !== 'string') return undefined
  const sent = `Text for job ${job}: ${text.trimEnd()}`
  return typeof command === 'string' && command.trim() ? `${command.trim()}\n${sent}` : sent
}
