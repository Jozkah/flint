import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Middleware,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider'
import { normalizeToolInputSchema } from '@/lib/chat/transport/toolSchema'

/** What every service takes for a name: OpenAI's rule, and Gemini's that no digit comes first. */
const PLAIN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

/** A few characters that tell one name from another, the same ones each time. */
function markOf(name: string): string {
  let mark = 2166136261
  for (let i = 0; i < name.length; i++) mark = Math.imul(mark ^ name.charCodeAt(i), 16777619)
  return (mark >>> 0).toString(36)
}

/** The names that not every service takes, and what each goes by instead. */
function otherNames({ tools, prompt }: LanguageModelV3CallOptions): Map<string, string> {
  const names = new Set(tools?.filter((tool) => tool.type === 'function').map((tool) => tool.name))
  for (const { content } of prompt) {
    if (typeof content === 'string') continue
    for (const part of content) if ('toolName' in part) names.add(part.toolName)
  }
  const taken = new Set([...names].filter((name) => PLAIN.test(name)))
  const others = new Map<string, string>()
  for (const name of names) {
    if (taken.has(name)) continue
    let plain = name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^(?![A-Za-z_])/, '_')
    if (!PLAIN.test(plain) || !/[A-Za-z0-9]/.test(plain) || taken.has(plain)) {
      plain = `${plain.slice(0, 56)}_${markOf(name)}`
    }
    taken.add(plain)
    others.set(name, plain)
  }
  return others
}

/** `params` with every tool under its plain name and with a schema any service reads. */
function plainly(
  params: LanguageModelV3CallOptions,
  others: Map<string, string>
): LanguageModelV3CallOptions {
  const { tools, toolChoice, prompt } = params
  const called = <T extends object>(part: T): T =>
    'toolName' in part && others.has(part.toolName as string)
      ? { ...part, toolName: others.get(part.toolName as string) }
      : part
  return {
    ...params,
    ...(tools && {
      tools: tools.map((tool) =>
        tool.type === 'function'
          ? {
              ...tool,
              name: others.get(tool.name) ?? tool.name,
              inputSchema: normalizeToolInputSchema(tool.inputSchema as Record<string, unknown>),
            }
          : tool
      ),
    }),
    ...(toolChoice && { toolChoice: called(toolChoice) }),
    ...(others.size > 0 && {
      prompt: prompt.map((message) =>
        typeof message.content === 'string'
          ? message
          : ({ ...message, content: message.content.map(called) } as typeof message)
      ),
    }),
  }
}

/**
 * Offers tools in a form that every service takes.
 *
 * An MCP server may name a tool `files.read` or `21st_magic` and describe its
 * arguments in ways only some services read. The others refuse the request, so
 * one such tool ended every chat, run and room it was offered in. The name is
 * changed on the way out and back on the way in: nobody else hears of it.
 */
export function plainTools(): LanguageModelV3Middleware {
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ params, model }) => {
      const others = otherNames(params)
      const result = await model.doGenerate(plainly(params, others))
      return { ...result, content: result.content.map(byItsOwn(others)) }
    },
    wrapStream: async ({ params, model }) => {
      const others = otherNames(params)
      const { stream, ...rest } = await model.doStream(plainly(params, others))
      if (others.size === 0) return { ...rest, stream }
      const back = byItsOwn(others)
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
            transform: (part, controller) => controller.enqueue(back(part)),
          })
        ),
      }
    },
  }
}

const byItsOwn = (others: Map<string, string>) => {
  const own = new Map([...others].map(([name, plain]) => [plain, name]))
  return <T extends object>(part: T): T =>
    'toolName' in part && own.has(part.toolName as string)
      ? { ...part, toolName: own.get(part.toolName as string) }
      : part
}
