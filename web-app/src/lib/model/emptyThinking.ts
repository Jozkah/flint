import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from '@ai-sdk/provider'

const EMPTY_BLOCK = /^\s*<(think|thinking|thought)>\s*<\/\1>\s*/
const TAGS = ['think', 'thinking', 'thought'].map((name) => [`<${name}>`, `</${name}>`])

/** Whether more text could still make this an empty thinking block. */
function mayBeEmptyBlock(text: string): boolean {
  const start = text.trimStart()
  return TAGS.some(([open, close]) => {
    if (open.startsWith(start)) return true
    return start.startsWith(open) && close.startsWith(start.slice(open.length).trimStart())
  })
}

/**
 * Drops an empty thinking block at the very start of a reply.
 *
 * With thinking Off, a model that opens a block on its own has it closed at
 * once, and llama-server then passes the empty pair on as part of the answer.
 */
export function withoutEmptyThinking(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',

    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate()
      const first = result.content.findIndex((part) => part.type === 'text')
      return {
        ...result,
        content: result.content.flatMap((part, i) => {
          if (i !== first || part.type !== 'text') return [part]
          const text = part.text.replace(EMPTY_BLOCK, '')
          return text || text === part.text ? [{ ...part, text }] : []
        }),
      }
    },

    wrapStream: async ({ doStream }) => {
      const result = await doStream()
      let settled = false
      /** The start of the reply, held while it may still be an empty block. */
      let held: { id: string; text: string } | null = null

      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (!settled && part.type === 'text-delta') {
              const text: string = (held?.text ?? '') + part.delta
              const rest = text.replace(EMPTY_BLOCK, '')
              // Spaces after the block may still be coming, so wait for a word.
              if (!rest || mayBeEmptyBlock(text)) {
                held = { id: part.id, text }
                return
              }
              settled = true
              held = null
              controller.enqueue({ ...part, delta: rest })
              return
            }
            if (held && part.type !== 'raw') {
              const rest = held.text.replace(EMPTY_BLOCK, '')
              if (rest) controller.enqueue({ type: 'text-delta', id: held.id, delta: rest })
              held = null
              settled = true
            }
            controller.enqueue(part)
          },
        })
      )
      return { ...result, stream }
    },
  }
}
