/**
 * Waiting that a Stop ends at once.
 *
 * Stop aborts a signal, but a promise does not watch it: a tool call that is
 * still out, an approval nobody has answered, or the setup before a request
 * (model load, tool refresh, compaction) kept the run going until it settled
 * on its own. Raced against the signal, the wait ends the moment Stop is
 * pressed; the work itself is left to finish or be cancelled by whoever owns
 * it, and its late result is dropped (or handed to `onLate` to release).
 */

export function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  onLate?: (value: T) => void
): Promise<T> {
  if (!signal) return work
  if (signal.aborted) {
    void work.then(
      (value) => onLate?.(value),
      () => {}
    )
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    let stopped = false
    const onAbort = () => {
      stopped = true
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (stopped) onLate?.(value)
        else resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        if (!stopped) reject(error)
      }
    )
  })
}
