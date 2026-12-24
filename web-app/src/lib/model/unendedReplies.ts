/**
 * Replies of servers that never say they are done.
 *
 * The SDK takes a stream without a finish reason for a failure. Some servers
 * give none, and every whole reply of theirs ended in an error. Whether one was
 * cut off is for the reader to judge.
 */
import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { failureFacts } from '@/lib/runRetry'

export function endsWithoutAWord(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream()
      let unended = false
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform(part, controller) {
              if (
                part.type === 'error' &&
                /ended without a finish reason/i.test(failureFacts(part.error).message ?? '')
              ) {
                unended = true
              } else if (part.type === 'finish' && unended) {
                controller.enqueue({ ...part, finishReason: { unified: 'other', raw: undefined } })
              } else {
                controller.enqueue(part)
              }
            },
          })
        ),
      }
    },
  }
}
