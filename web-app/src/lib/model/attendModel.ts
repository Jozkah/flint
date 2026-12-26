import type { LanguageModel, UIMessageChunk } from 'ai'
import { listening, type PatienceHooks, type Waiting } from './patientModel'

/** What a call that was never finished reads. The model is told the same. */
export const ABANDONED_CALL =
  'This call broke off before it was complete, so it did not run.'

/** Nothing to show, but proof that the request is still being looked after. */
const HEARTBEAT: UIMessageChunk = {
  type: 'message-metadata',
  messageMetadata: undefined,
}

/**
 * A patient model for one reply, and that reply's stream with what became of
 * the connection worked into it: each wait, and work the server does unseen, is
 * felt as activity, so nothing takes the silence for a stall, and a tool call
 * that was dropped half-written is settled with whatever `abandoned` says of
 * it, after its start was shown.
 */
export function attend(
  model: LanguageModel,
  {
    onWait,
    onAskedOn,
    abandoned,
    wantsWords,
  }: Pick<PatienceHooks, 'onWait' | 'onAskedOn' | 'wantsWords'> & {
    abandoned: (toolCallId: string, toolName: string) => UIMessageChunk[]
  }
): {
  model: LanguageModel
  through: (stream: ReadableStream<UIMessageChunk>) => ReadableStream<UIMessageChunk>
} {
  const names = new Map<string, string>()
  const dropped = new Set<string>()
  let beat = () => {}

  type Controller = TransformStreamDefaultController<UIMessageChunk>
  const settle = (controller: Controller) => {
    for (const id of dropped) {
      const name = names.get(id)
      if (name === undefined) continue
      dropped.delete(id)
      for (const chunk of abandoned(id, name)) controller.enqueue(chunk)
    }
  }

  return {
    model: listening(model, {
      onWait: (wait: Waiting | null) => {
        beat()
        onWait?.(wait)
      },
      onAlive: () => beat(),
      onAbandoned: (id) => dropped.add(id),
      onAskedOn,
      wantsWords,
    }),
    through: (stream) =>
      stream.pipeThrough(
        new TransformStream<UIMessageChunk, UIMessageChunk>({
          start(controller) {
            beat = () => {
              try {
                controller.enqueue(HEARTBEAT)
              } catch {
                // Nobody is reading any more.
              }
            }
          },
          transform(chunk, controller) {
            settle(controller)
            if (chunk.type === 'tool-input-start') {
              names.set(chunk.toolCallId, chunk.toolName)
            }
            controller.enqueue(chunk)
          },
          flush: settle,
        })
      ),
  }
}
