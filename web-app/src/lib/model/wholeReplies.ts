/**
 * A reply that says it is over is whole, however its connection ends. Some
 * servers drop it there instead of closing it. That read as a failure: the reply
 * was asked for again, and the model added to what was done.
 */

/** The words of each protocol for it. Google's come with every piece from some models. */
const OVER =
  /^data: ?\[DONE\]|"finish_reason" ?: ?"[a-z]|"type" ?: ?"(?:message_stop|response\.(?:completed|incomplete))"/m
/** Longer than any of them, for one that comes in two pieces. */
const LONGEST = 60

export function wholeWhenItSaysSo(
  body: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let last = ''
  let over = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) return controller.close()
        if (!over) {
          last = last.slice(-LONGEST) + decoder.decode(value, { stream: true })
          over = OVER.test(last)
        }
        controller.enqueue(value)
      } catch (failure) {
        if (over) controller.close()
        else controller.error(failure)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}
