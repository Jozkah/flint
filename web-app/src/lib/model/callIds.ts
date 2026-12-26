/**
 * The id that ties a tool call to its result.
 *
 * Servers give them out by rules of their own. One that starts again from zero
 * in every reply put a new call in the place of an earlier one. And some take
 * back no other kind than theirs, so a chat in which another model had called a
 * tool was refused for good.
 */
import type {
  LanguageModelV3Middleware,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

/** `id`, or one like it while a call in `used` goes by it. Taken from then on. */
export function distinct(id: string, used: Set<string>): string {
  const [, stem, number] = /^([^]*?)(\d{0,9})$/.exec(id)!
  let next = id
  for (let n = Number(number) + 1; !next || used.has(next); n++) next = `${stem || 'call_'}${n}`
  used.add(next)
  return next
}

/** The ids of the calls in a Chat Completions request. */
export function callsIn(body: Json): string[] {
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : []
  return messages.flatMap((message) =>
    ((message?.tool_calls ?? []) as Json[]).map((call) => String(call.id))
  )
}

/** Has every call a model makes in a conversation go by an id of its own. */
export function distinctCallIds(): LanguageModelV3Middleware {
  // Also what this model gave out before: a call that broke off is asked for
  // again, and the page has seen its id by then.
  const used = new Set<string>()
  const own = (id: string) => distinct(id, used)
  const remember = (prompt: LanguageModelV3Prompt) => {
    for (const { role, content } of prompt) {
      if (role !== 'assistant') continue
      for (const part of content) if (part.type === 'tool-call') used.add(part.toolCallId)
    }
  }

  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, params }) => {
      remember(params.prompt)
      const result = await doGenerate()
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === 'tool-call' && !part.providerExecuted
            ? { ...part, toolCallId: own(part.toolCallId) }
            : part
        ),
      }
    },
    wrapStream: async ({ doStream, params }) => {
      remember(params.prompt)
      const { stream, ...rest } = await doStream()
      /** The calls being written, by the server's id, first come first. */
      const writing = new Map<string, string[]>()
      const rename = new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
        transform(part, controller) {
          if ('providerExecuted' in part && part.providerExecuted) return controller.enqueue(part)
          switch (part.type) {
            case 'tool-input-start': {
              const id = own(part.id)
              writing.set(part.id, [...(writing.get(part.id) ?? []), id])
              return controller.enqueue({ ...part, id })
            }
            case 'tool-input-delta':
            case 'tool-input-end': {
              const ids = writing.get(part.id) ?? []
              return controller.enqueue({ ...part, id: ids[ids.length - 1] ?? part.id })
            }
            case 'tool-call': {
              const toolCallId = writing.get(part.toolCallId)?.shift() ?? own(part.toolCallId)
              return controller.enqueue({ ...part, toolCallId })
            }
            default:
              return controller.enqueue(part)
          }
        },
      })
      return { ...rest, stream: stream.pipeThrough(rename) }
    },
  }
}

const WANTS_OTHER_IDS = [
  // Mistral: its service, the templates of its models.
  /call ids?.{0,80}length (?:of |>= )?9\b/i,
  // Claude, Bedrock.
  /tool_?use(_?id|\.id).{0,120}pattern|tool_use.? ids must be unique/i,
  // OpenAI.
  /(tool_calls\S*\.id|call_id)\W.{0,20}too long/i,
]

/** Nine letters and digits, the same ones for the same text: any server takes that. */
function brief(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193)
    b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b)
  }
  return [a, b].map((n) => (n >>> 0).toString(36).padStart(7, '0').slice(-5)).join('').slice(1)
}

/** `body` with other names for its calls, and their results by the same. */
function renamed(body: Json): Json {
  const made = new Map<unknown, number>()
  const now = new Map<unknown, string>()
  const call = (id: unknown) => {
    const before = made.get(id) ?? 0
    made.set(id, before + 1)
    const name = brief(before ? `${id}#${before}` : String(id))
    now.set(id, name)
    return name
  }
  const result = (id: unknown) => now.get(id) ?? brief(String(id))

  const block = (part: Json): Json => {
    const { toolUse, toolResult } = part as { toolUse?: Json; toolResult?: Json }
    if (part.type === 'tool_use') return { ...part, id: call(part.id) }
    if (part.type === 'tool_result') return { ...part, tool_use_id: result(part.tool_use_id) }
    if (toolUse) return { ...part, toolUse: { ...toolUse, toolUseId: call(toolUse.toolUseId) } }
    return toolResult
      ? { ...part, toolResult: { ...toolResult, toolUseId: result(toolResult.toolUseId) } }
      : part
  }
  const message = (said: Json): Json => {
    if (said.type === 'function_call') return { ...said, call_id: call(said.call_id) }
    if (said.type === 'function_call_output') return { ...said, call_id: result(said.call_id) }
    if (said.role === 'tool') return { ...said, tool_call_id: result(said.tool_call_id) }
    if (Array.isArray(said.tool_calls)) {
      return { ...said, tool_calls: (said.tool_calls as Json[]).map((c) => ({ ...c, id: call(c.id) })) }
    }
    return Array.isArray(said.content)
      ? { ...said, content: (said.content as Json[]).map(block) }
      : said
  }
  const field = Array.isArray(body.input) ? 'input' : 'messages'
  return Array.isArray(body[field])
    ? { ...body, [field]: (body[field] as Json[]).map(message) }
    : body
}

/** Servers that take back only ids of their own kind, or each only once. */
export function plainCallIds(server: { baseUrl: string | undefined; modelId: string }): Quirk {
  const wanted = memoryOf<boolean>('call ids', server.baseUrl, server.modelId)
  return {
    fit: (body) => (wanted.get() ? renamed(body) : body),
    learn(refusal) {
      if (wanted.get() || !WANTS_OTHER_IDS.some((wording) => wording.test(refusal))) return false
      wanted.set(true)
      return true
    },
  }
}
