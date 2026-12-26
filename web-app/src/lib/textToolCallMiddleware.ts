import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3Middleware,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import {
  beginsAsCall,
  findCall,
  findMarker,
  onlyOpensCode,
  parseBareCalls,
  parseTextToolCalls,
  partialMarkerLength,
  type ArgTypes,
  type Found,
  type TextToolCall,
} from '@/lib/textToolCalls'

/**
 * Turns tool calls a model wrote as text into real tool calls.
 *
 * Only acts when the request carries tools, and stands down for a response that
 * already has a structured tool call. A call to a tool that is not offered, or
 * with arguments nobody can read, is handed on as well: whoever runs the calls
 * tells the model, while a reply left as text would end the work.
 */

interface Context {
  names: Set<string>
  types: ArgTypes
  /** The request asked for words: calls are dropped. */
  mute: boolean
  /** These, in a code block, are what the answer shows, not calls to make. */
  shows: (calls: TextToolCall[]) => boolean
}

/** How the id of a call made out of text begins. */
const OF_TEXT = 'call_text_'

/** What the conversation says about calls in a code block: see `Context.shows`. */
function shownIn(prompt: LanguageModelV3CallOptions['prompt']): Context['shows'] {
  const made = prompt.flatMap((message) =>
    message.role === 'assistant'
      ? message.content.filter((part) => part.type === 'tool-call')
      : []
  )
  const asked = prompt.filter((message) => message.role === 'user').pop()?.content ?? []
  // The server reads the calls of this model, or the person writes about calls.
  const always =
    made.some((call) => !call.toolCallId.startsWith(OF_TEXT)) ||
    asked.some((part) => part.type === 'text' && findMarker(part.text) !== -1)
  // One that was made before, and here it is again, was meant to be shown.
  const before = new Set(made.map((call) => call.toolName + JSON.stringify(call.input)))
  return (calls) =>
    always || calls.every((call) => before.has(call.name + JSON.stringify(call.args)))
}

function contextFor(params: LanguageModelV3CallOptions): Context | null {
  const names = new Set<string>()
  const types: ArgTypes = {}
  for (const tool of params.tools ?? []) {
    if (tool.type !== 'function') continue
    names.add(tool.name)
    types[tool.name] = {}
    const properties = (tool.inputSchema as { properties?: Record<string, unknown> })
      ?.properties
    if (!properties) continue
    for (const [key, schema] of Object.entries(properties)) {
      const type = (schema as { type?: unknown } | null)?.type
      if (typeof type === 'string') types[tool.name][key] = type
    }
  }
  if (names.size === 0) return null
  return { names, types, mute: params.toolChoice?.type === 'none', shows: shownIn(params.prompt) }
}

let counter = 0
function callId(): string {
  counter += 1
  return `${OF_TEXT}${Date.now().toString(36)}_${counter}`
}

function toToolCallPart(call: TextToolCall) {
  return {
    type: 'tool-call' as const,
    toolCallId: callId(),
    toolName: call.name,
    input: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
  }
}

const runs = (call: TextToolCall, { names }: Context) =>
  names.has(call.name) && typeof call.args !== 'string'

/** Parse `text` from its first marker onward; null leaves the text alone. */
function convert(text: string, context: Context): (Found & { before: string }) | null {
  if (beginsAsCall(text, context.names)) {
    const bare = parseBareCalls(text)
    const shown = bare && text.trimStart().startsWith('```') && context.shows(bare.calls)
    return bare && !shown ? { before: '', ...bare } : null
  }
  for (let place = findCall(text); place; place = findCall(text, place.at + 1)) {
    const { at, within } = place
    const parsed = parseTextToolCalls(text.slice(at), context.types)
    const all = parsed?.calls.every((call) => runs(call, context))
    if (within === 'words') {
      // An answer that shows what a call looks like goes on after it.
      return parsed && (all || !parsed.rest) ? { before: text.slice(0, at), ...parsed } : null
    }
    // One in code is shown where the block is closed after words, or words follow.
    if (!parsed || (within === 'code' ? parsed.rest.replace(/^`+\s*/, '') : parsed.rest)) continue
    if (context.shows(parsed.calls)) continue
    if (within === 'code') return { before: '', calls: parsed.calls, rest: '' }
    if (all) return { before: text.slice(0, at), calls: parsed.calls, rest: '' }
  }
  return null
}

/** The calls a reply without words ends its thoughts with. Some servers take them for a part of these. */
function convertThought(thought: string, context: Context): TextToolCall[] {
  const found = convert(thought, context)
  return found && !found.rest && found.calls.every((call) => runs(call, context)) ? found.calls : []
}

function asToolCalls(reason: LanguageModelV3FinishReason): LanguageModelV3FinishReason {
  return reason.unified === 'stop' ? { ...reason, unified: 'tool-calls' } : reason
}

interface BlockState {
  /** Nothing was passed on yet. */
  fresh: boolean
  /** The text passed on so far. */
  shown: string
  /** Text held back because it may be the start of a marker. */
  pending: string
  /** Everything from the marker onward, once one was seen. */
  captured: string | null
}

export function textToolCallMiddleware(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',

    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate()
      const context = contextFor(params)
      if (!context || result.content.some((part) => part.type === 'tool-call')) {
        return result
      }
      const content: LanguageModelV3Content[] = []
      let converted = false
      const take = (calls: TextToolCall[]) => {
        if (context.mute || calls.length === 0) return
        converted = true
        for (const call of calls) content.push(toToolCallPart(call))
      }
      let said = false
      let thought = ''
      for (const part of result.content) {
        if (part.type === 'reasoning') thought += part.text
        if (part.type === 'text' && part.text.trim()) said = true
        const found = part.type === 'text' ? convert(part.text, context) : null
        if (!found) {
          content.push(part)
          continue
        }
        const text = `${found.before}${found.before && found.rest ? '\n' : ''}${found.rest}`.trim()
        if (text) content.push({ type: 'text', text })
        take(found.calls)
      }
      if (!said) take(convertThought(thought, context))
      return {
        ...result,
        content,
        finishReason: converted ? asToolCalls(result.finishReason) : result.finishReason,
      }
    },

    wrapStream: async ({ doStream, params }) => {
      const result = await doStream()
      const context = contextFor(params)
      if (!context) return result

      const blocks = new Map<string, BlockState>()
      let nativeToolCall = false
      // Held until the end: a structured call from the server wins over one
      // recovered from text, so the two can never both run.
      const deferred: TextToolCall[] = []
      let said = false
      let thought = ''

      const emitText = (
        controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
        id: string,
        delta: string
      ) => {
        if (delta) controller.enqueue({ type: 'text-delta', id, delta })
      }

      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (part.type === 'tool-call' || part.type === 'tool-input-start') {
              nativeToolCall = true
            }

            if (nativeToolCall && part.type !== 'finish') {
              // Release anything held; a structured call means text is just text.
              for (const [id, block] of blocks) {
                emitText(controller, id, block.pending + (block.captured ?? ''))
                block.pending = ''
                block.captured = null
              }
              controller.enqueue(part)
              return
            }

            switch (part.type) {
              case 'text-start':
                blocks.set(part.id, { fresh: true, shown: '', pending: '', captured: null })
                controller.enqueue(part)
                return

              case 'text-delta': {
                const block = blocks.get(part.id)
                if (!block) {
                  controller.enqueue(part)
                  return
                }
                if (block.captured !== null) {
                  block.captured += part.delta
                  return
                }
                const text = block.pending + part.delta
                said ||= text.trim() !== ''
                const isCall = block.fresh ? beginsAsCall(text, context.names) : false
                if (isCall !== false) {
                  block.pending = isCall ? '' : text
                  block.captured = isCall ? text : null
                  return
                }
                if (block.fresh && onlyOpensCode(text)) {
                  block.pending = text
                  return
                }
                block.fresh = false
                const { length } = block.shown
                const call = findMarker(text) === -1 ? null : findCall(block.shown + text, length)
                // What is around it goes with a call in code.
                const from = call
                  ? call.within === 'code'
                    ? 0
                    : call.at - length
                  : text.length - partialMarkerLength(text)
                emitText(controller, part.id, text.slice(0, from))
                block.shown += text.slice(0, from)
                block.pending = call ? '' : text.slice(from)
                block.captured = call ? text.slice(from) : null
                return
              }

              case 'text-end': {
                const block = blocks.get(part.id)
                blocks.delete(part.id)
                if (!block) {
                  controller.enqueue(part)
                  return
                }
                const held = block.captured ?? ''
                const found = held ? convert(block.shown + held, context) : null
                if (found) {
                  emitText(controller, part.id, found.before.slice(block.shown.length) + found.rest)
                  controller.enqueue(part)
                  deferred.push(...found.calls)
                } else {
                  emitText(controller, part.id, block.pending + held)
                  controller.enqueue(part)
                }
                return
              }

              case 'reasoning-delta':
                thought += part.delta
                controller.enqueue(part)
                return

              case 'finish': {
                if (!said) deferred.push(...convertThought(thought, context))
                const recovered = nativeToolCall || context.mute ? [] : deferred
                for (const call of recovered) {
                  controller.enqueue(toToolCallPart(call))
                }
                controller.enqueue(
                  recovered.length > 0
                    ? { ...part, finishReason: asToolCalls(part.finishReason) }
                    : part
                )
                return
              }

              default:
                controller.enqueue(part)
            }
          },
        })
      )

      return { ...result, stream }
    },
  }
}
