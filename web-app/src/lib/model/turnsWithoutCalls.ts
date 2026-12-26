/**
 * Turns in which the model may not call tools, in a conversation in which it
 * has: the message that closes a run, the last step of a room turn, a chat
 * whose tools were turned off.
 */
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Middleware,
} from '@ai-sdk/provider'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

/** `base` with the choice of Claude's API that turns calls off. */
export function withCallsOff(base: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => {
    const body = JSON.parse(init?.body as string) as Json
    return base(input, {
      ...init,
      body: JSON.stringify({ ...body, tool_choice: { type: 'none' } }),
    })
  }
}

/**
 * Leaves the tools in such a request. The SDK takes them out for Claude and for
 * Bedrock, and for Bedrock every past call and result as well, so the model had
 * to sum up work it could not see. To the newest Claude models a request
 * without its tools is another conversation, in which their thinking is refused.
 *
 * `mute` is the model with calls turned off. An API without such a choice has
 * to go by the words of the prompt.
 */
export function toolsStayInView(mute?: LanguageModelV3): LanguageModelV3Middleware {
  const withoutCalls = (params: LanguageModelV3CallOptions) =>
    params.toolChoice?.type === 'none' && !!params.tools?.length
  const inView = (params: LanguageModelV3CallOptions) => ({
    ...params,
    toolChoice: { type: 'auto' as const },
  })
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, params, model }) =>
      withoutCalls(params) ? (mute ?? model).doGenerate(inView(params)) : doGenerate(),
    wrapStream: async ({ doStream, params, model }) =>
      withoutCalls(params) ? (mute ?? model).doStream(inView(params)) : doStream(),
  }
}

const WANTS_TOOLS =
  /must define tools|without .?tools=|toolConfig field must be defined/i
/** Groq, which checks the calls of a conversation as it does those of a reply. */
const WANTS_EACH = /attempted to call tool '([^']+)' which was not in request\.tools/i

type Message = { content?: unknown; tool_calls?: { function?: { name?: string } }[] }

/** The names of the tools a request offers, in either format. */
const offeredIn = (body: Json): (string | undefined)[] =>
  ((body.tools ?? []) as { name?: string; function?: { name?: string } }[]).map(
    (tool) => tool.function?.name ?? tool.name
  )

/** The tools a conversation has calls of, in the format of the request. */
function calledIn(body: Json): { names: string[]; claudes: boolean } {
  const messages = Array.isArray(body.messages) ? (body.messages as Message[]) : []
  const blocks = messages.flatMap((m) =>
    Array.isArray(m.content)
      ? (m.content as { type?: string; name?: string }[]).filter((b) => b.type === 'tool_use')
      : []
  )
  const names = [
    ...blocks.map((b) => b.name),
    ...messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function?.name)),
  ].filter((name): name is string => !!name)
  return { names: [...new Set(names)], claudes: blocks.length > 0 }
}

/** `body` with tools of those names that are there to be named, not to be called. */
function withStandIns(body: Json, { names, claudes }: ReturnType<typeof calledIn>): Json {
  const description = 'Not available any more. Do not call it.'
  const schema = { type: 'object', properties: {} }
  const standIns = names.map((name) =>
    claudes
      ? { name, description, input_schema: schema }
      : { type: 'function', function: { name, description, parameters: schema } }
  )
  const offered = (body.tools ?? []) as unknown[]
  return {
    ...body,
    tools: [...offered, ...standIns],
    ...(offered.length === 0 ? { tool_choice: claudes ? { type: 'none' } : 'none' } : {}),
  }
}

const isOff = (choice: unknown) =>
  choice === 'none' || (choice as { type?: string } | undefined)?.type === 'none'

/**
 * Gateways that hand a request on to Bedrock take a conversation with calls in
 * it only while tools are offered, and know no choice that turns calls off. Groq
 * wants each tool that was ever called, those turned off since included.
 */
export function pastCallsNeedTools(server: {
  baseUrl: string | undefined
  modelId: string
}): Quirk {
  const wants = memoryOf<{ tools?: boolean; each?: boolean; noChoice?: boolean }>(
    'past calls',
    server.baseUrl,
    server.modelId
  )
  return {
    readsReplies: true,
    fit(body) {
      const { tools, each, noChoice } = wants.get() ?? {}
      let fitted = body
      const offered = offeredIn(body)
      if (each || (tools && offered.length === 0)) {
        const called = calledIn(body)
        const names = called.names.filter((name) => !offered.includes(name))
        if (names.length > 0) fitted = withStandIns(body, { ...called, names })
      }
      if (noChoice && isOff(fitted.tool_choice)) {
        fitted = { ...fitted }
        delete fitted.tool_choice
      }
      return fitted
    },
    learn(refusal, sent) {
      const before = wants.get() ?? {}
      const tools = before.tools || WANTS_TOOLS.test(refusal)
      const missing = WANTS_EACH.exec(refusal)?.[1]
      // One that is not in the conversation the model made up just now.
      const each =
        before.each ||
        (missing !== undefined &&
          calledIn(sent).names.includes(missing) &&
          !offeredIn(sent).includes(missing))
      const noChoice =
        before.noChoice || (isOff(sent.tool_choice) && refusal.includes('tool_choice'))
      wants.set({ tools, each, noChoice })
      return (
        tools !== !!before.tools || each !== !!before.each || noChoice !== !!before.noChoice
      )
    },
  }
}
