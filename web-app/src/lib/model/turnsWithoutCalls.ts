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

type Message = { content?: unknown; tool_calls?: { function?: { name?: string } }[] }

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

/** Tools of those names that are there to be named, not to be called. */
function standIns({ names, claudes }: ReturnType<typeof calledIn>): Json {
  const description = 'Not available any more. Do not call it.'
  const schema = { type: 'object', properties: {} }
  return claudes
    ? {
        tools: names.map((name) => ({ name, description, input_schema: schema })),
        tool_choice: { type: 'none' },
      }
    : {
        tools: names.map((name) => ({
          type: 'function',
          function: { name, description, parameters: schema },
        })),
        tool_choice: 'none',
      }
}

const isOff = (choice: unknown) =>
  choice === 'none' || (choice as { type?: string } | undefined)?.type === 'none'

/**
 * Gateways that hand a request on to Bedrock take a conversation with calls in
 * it only while tools are offered, and know no choice that turns calls off.
 */
export function pastCallsNeedTools(server: {
  baseUrl: string | undefined
  modelId: string
}): Quirk {
  const wants = memoryOf<{ tools?: boolean; noChoice?: boolean }>(
    'past calls',
    server.baseUrl,
    server.modelId
  )
  return {
    fit(body) {
      const { tools, noChoice } = wants.get() ?? {}
      let fitted = body
      if (tools && !(body.tools as unknown[] | undefined)?.length) {
        const called = calledIn(body)
        if (called.names.length > 0) fitted = { ...body, ...standIns(called) }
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
      const noChoice =
        before.noChoice || (isOff(sent.tool_choice) && refusal.includes('tool_choice'))
      wants.set({ tools, noChoice })
      return tools !== !!before.tools || noChoice !== !!before.noChoice
    },
  }
}
