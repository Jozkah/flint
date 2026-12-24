import { i18n } from '@/i18n/react-i18next-compat'
import { isContextLengthError } from '@/lib/compaction'
import { wordsOf } from '@/lib/runRetry'
import { isLocalChatServer } from '@/lib/chat/transport/localServer'
import { getProviderApiType } from '@/lib/providerCaps'
import { isOwnServer } from '@/lib/remoteSamplingDefaults'
import { memoryOf, type Json, type Quirk } from './serverQuirks'

/**
 * What a server turned out not to take of the tools it was offered.
 *
 * One tool it cannot read is enough for it to refuse the whole request, whatever
 * the user had asked, and MCP servers describe their tools as they like. So what
 * the refusal is about is put right in every tool, or that one tool is left out.
 */
type Known = {
  /** The definitions it refused, word for word. */
  refused: string[]
  /** The rule for the names of arguments. */
  names?: string
  /** The most characters a description may have. */
  longest?: number
  /** Every argument has to have a type. */
  typed?: boolean
  /** No value an argument may have can be empty. */
  filled?: boolean
  /** The keywords of a schema that it does not take. */
  without?: string[]
  /** Something in one of the schemas, and it did not say in which: they keep what they need. */
  bare?: boolean
  /** The most tools a request may hold. */
  most?: number
}

type Definition = Json & { name?: string; description?: string }

type Server = { baseUrl: string | undefined; modelId: string }
const memory = (server: Server) =>
  memoryOf<Known>('definitions', server.baseUrl, server.modelId)

const isJson = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** What says nothing in a request without tools, and is refused there by some. */
const ABOUT_TOOLS = ['tools', 'tool_choice', 'parallel_tool_calls', 'toolConfig']

/**
 * Goes through the definitions in a request, in whichever protocol it is. The
 * ones `change` gives nothing for are left out.
 */
function eachDefinition(body: Json, change: (one: Definition) => Definition | undefined): Json {
  const inTool = (tool: Json): Json | undefined => {
    if (Array.isArray(tool.functionDeclarations)) {
      const kept = tool.functionDeclarations.map(change).filter((one) => one !== undefined)
      return kept.length > 0 ? { ...tool, functionDeclarations: kept } : undefined
    }
    const inner = ['function', 'toolSpec'].find((key) => isJson(tool[key]))
    const next = change((inner ? tool[inner] : tool) as Definition)
    return next && inner ? { ...tool, [inner]: next } : next
  }
  // Bedrock keeps them in here; Gemini's setting of the same name has none.
  const config = isJson(body.toolConfig) && 'tools' in body.toolConfig ? body.toolConfig : undefined
  const tools = (config ?? body).tools
  if (!Array.isArray(tools)) return body
  const kept = tools.map(inTool).filter((tool) => tool !== undefined)
  if (kept.length > 0) {
    return config ? { ...body, toolConfig: { ...config, tools: kept } } : { ...body, tools: kept }
  }
  return Object.fromEntries(Object.entries(body).filter(([key]) => !ABOUT_TOOLS.includes(key)))
}

function definitionsIn(body: Json): Definition[] {
  const all: Definition[] = []
  eachDefinition(body, (one) => {
    all.push(one)
    return one
  })
  return all
}

/** Has `change` go over `schema` and every schema inside it. */
function eachSchema(schema: unknown, change: (one: Json) => Json): unknown {
  if (!isJson(schema)) return schema
  const inside = (part: unknown) => eachSchema(part, change)
  const next = { ...change(schema) }
  for (const key of ['properties', '$defs', 'definitions']) {
    const part = next[key]
    if (isJson(part)) {
      next[key] = Object.fromEntries(Object.entries(part).map(([k, v]) => [k, inside(v)]))
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(next[key])) next[key] = next[key].map(inside)
  }
  if (isJson(next.items)) next.items = inside(next.items)
  return next
}

const SAYS_WHAT_IT_IS = ['type', '$ref', 'anyOf', 'oneOf', 'allOf']
function withType(schema: Json): Json {
  if (SAYS_WHAT_IT_IS.some((key) => key in schema)) return schema
  const example = Array.isArray(schema.enum) ? schema.enum[0] : schema.const
  const type =
    'properties' in schema
      ? 'object'
      : 'items' in schema
        ? 'array'
        : typeof example === 'number' || typeof example === 'boolean'
          ? typeof example
          : 'string'
  return { type, ...schema }
}

/** `schema` without the empty string among the values it allows. */
function withFilledValues({ enum: values, ...rest }: Json): Json {
  if (!Array.isArray(values)) return values === undefined ? rest : { ...rest, enum: values }
  const filled = values.filter((value) => value !== '')
  return filled.length > 0 ? { ...rest, enum: filled } : rest
}

function shortened(text: string, longest: number): string {
  return text.length <= longest ? text : `${text.slice(0, longest - 1).replace(/\s+\S*$/, '')}…`
}

/** `one` as the server is known to take it; nothing when it is known not to. */
function taken(one: Definition, known: Known): Definition | undefined {
  let next = one
  const { longest, names, typed, filled, without, bare } = known
  if (longest !== undefined && next.description) {
    next = { ...next, description: shortened(next.description, longest) }
  }
  let callable = true
  const rule = names === undefined ? undefined : patternOf(names)
  const change = (schema: Json): Json => {
    let mended = typed ? withType(schema) : schema
    if (filled) mended = withFilledValues(mended)
    if (without || bare) {
      mended = Object.fromEntries(
        Object.entries(mended).filter(
          ([key]) => !without?.includes(key) && (!bare || ESSENTIAL.test(key))
        )
      )
    }
    if (rule && isJson(mended.properties)) {
      const kept = Object.entries(mended.properties).filter(([name]) => rule.test(name))
      const needed = Array.isArray(mended.required) ? (mended.required as string[]) : []
      if (needed.some((name) => !rule.test(name))) callable = false
      mended = { ...mended, properties: Object.fromEntries(kept) }
    }
    return mended
  }
  if (typed || filled || without || bare || names !== undefined) {
    for (const key of ['parameters', 'parametersJsonSchema', 'input_schema', 'inputSchema']) {
      const schema = next[key]
      if (!isJson(schema)) continue
      const mended = isJson(schema.json)
        ? { ...schema, json: eachSchema(schema.json, change) }
        : eachSchema(schema, change)
      next = { ...next, [key]: mended }
    }
  }
  return callable && !known.refused.includes(JSON.stringify(next)) ? next : undefined
}

function patternOf(source: string): RegExp | undefined {
  try {
    return new RegExp(source)
  } catch {
    return undefined
  }
}

/** All that a refusal says, without the JSON around it and what it quotes of the request. */
function allItSays(refusal: unknown): string {
  if (typeof refusal === 'string') {
    try {
      const inside: unknown = JSON.parse(refusal)
      if (typeof inside === 'object') return allItSays(inside)
    } catch {
      // Plain words.
    }
    return refusal
  }
  if (Array.isArray(refusal)) {
    // A place in the request, or several complaints.
    return refusal.map(allItSays).join(refusal.some(isJson) ? ' ' : '.')
  }
  if (!isJson(refusal)) return String(refusal ?? '')
  return Object.entries(refusal)
    .filter(([key]) => key !== 'input' && key !== 'ctx')
    .map(([, value]) => allItSays(value))
    .join(' ')
}

const TOO_MANY =
  /too many (tools|functions|function[ _]declarations)\b|['"`]?\b(tools|functions|function[ _]?declarations)\b['"`]?.{0,40}(too (long|many)|maximum number|at most|no more than|exceed)|(maximum|at most|no more than|up to|limit of)\D{0,30}\d+ (tools|functions|function[ _]declarations)\b/i

/** The most tools a refusal allows, when that is what it is about. */
function mostIn(said: string, offered: number): number | undefined {
  if (!TOO_MANY.test(said) || isContextLengthError(new Error(said))) return undefined
  const numbers = [...said.matchAll(/\d+/g)]
    .map(([digits]) => Number(digits))
    // 400 is the status, and nobody takes less than a handful.
    .filter((n) => n < offered && n >= 8 && n !== 400)
  return numbers.length > 0 ? Math.max(...numbers) : offered > HOSTED ? HOSTED : offered >> 1
}

/** The definition a refusal is about, when it is about one. */
function definitionMeant(said: string, sent: Json, all: Definition[]): Definition | undefined {
  const [first] = Array.isArray(sent.tools) ? sent.tools : []
  const place =
    /function_?declarations?\[(\d+)\]/i.exec(said) ??
    // Gemini has them all in its first tool: that number says nothing.
    (isJson(first) && 'functionDeclarations' in first
      ? null
      : /\btools?['"`]?\s*(?:\[|\.|,\s*)(\d+)/i.exec(said))
  if (place) return all[Number(place[1])]
  if (!/schema|parameter|definition|declaration/i.test(said)) return undefined
  const quoted = [...said.matchAll(/['"`]([^'"`\s]+)['"`]/g)].map(([, word]) => word)
  return all.find((one) => one.name !== undefined && quoted.includes(one.name))
}

/** Servers that hold a model to the schemas of its tools make a grammar of them first. */
const NO_GRAMMAR = /\bgrammar\b|json schema (error|conversion)/i

/** What a schema says nothing without. */
const ESSENTIAL =
  /^(type|properties|items|required|anyOf|oneOf|allOf|\$ref|\$defs|definitions|description|enum)$/

/** The keywords a refusal may be about: the one its path ends with, then those it quotes. */
function keywordsIn(said: string): string[] {
  const path = /\.([A-Za-z$]+)(?:\[\d+\])*['"`]?\s*:/.exec(said)
  const quoted = said.matchAll(/['"`]([A-Za-z$]+)['"`]/g)
  return [...(path ? [path] : []), ...quoted]
    .map(([, word]) => word)
    .filter((word) => !ESSENTIAL.test(word))
}

/** The rules a refusal of one definition may state for all of them. */
function rulesIn(said: string, known: Known): Partial<Known>[] {
  const names = /keys? should match pattern\s*['"`]([^'"`]+)['"`]/i.exec(said)?.[1]
  const longest = /description/i.test(said)
    ? /(?:maximum|max|at most|up to)\D{0,30}(\d+)/i.exec(said)?.[1]
    : undefined
  const typed =
    /missing field|type field|(have|specify|include) an? ['"`]?type|['"`]type['"`].{0,30}(required|missing)|(required|missing).{0,30}['"`]type['"`]/i.test(
      said
    )
  return [
    ...(names ? [{ names }] : []),
    ...(longest ? [{ longest: Number(longest) }] : []),
    ...(typed ? [{ typed }] : []),
    ...(/\benum\b.{0,40}\bempty\b/i.test(said) ? [{ filled: true }] : []),
    ...keywordsIn(said).map((word) => ({ without: [...(known.without ?? []), word] })),
  ]
}

export function refusedDefinitions(server: Server): Quirk {
  const about = memory(server)
  /** What went during this request, and the words it was refused with. */
  const gone = new Map<string, string>()
  return {
    fit(body) {
      const known = about.get()
      if (!known) return body
      let left = known.most ?? Infinity
      return eachDefinition(body, (one) => {
        const next = taken(one, known)
        return next && left-- > 0 ? next : undefined
      })
    },
    learn(refusal, sent) {
      const all = definitionsIn(sent)
      if (all.length === 0) return false
      const known: Known = about.get() ?? { refused: [] }
      const said = allItSays(refusal).replace(/\\+(?=['"`])/g, '')
      const one = definitionMeant(said, sent, all)
      if (!one) {
        const most = mostIn(said, all.length)
        if (most === undefined && (known.bare || !NO_GRAMMAR.test(said))) return false
        about.set({ ...known, ...(most === undefined ? { bare: true } : { most }) })
        return true
      }
      const now = rulesIn(said, known)
        .map((rule) => ({ ...known, ...rule }))
        .find((rules) => JSON.stringify(taken(one, rules)) !== JSON.stringify(one)) ?? {
        ...known,
        refused: [...known.refused, JSON.stringify(one)],
      }
      about.set(now)
      for (const each of all) if (!taken(each, now)) gone.set(String(each.name), wordsOf(refusal))
      return true
    },
    settled() {
      if (gone.size === 0) return
      const [tool, [description]] = [[...gone.keys()].join(', '), gone.values()]
      gone.clear()
      void import('sonner')
        .then(({ toast }) =>
          toast.warning(i18n.t('chat:transport.toolLeftOut', { tool, model: server.modelId }), {
            description,
          })
        )
        .catch(() => console.warn('[tools] left out:', tool, description))
    },
  }
}

/** What every hosted service takes that says how many tools a request may hold. */
const HOSTED = 128

/**
 * The most tools a request to this provider may hold. Claude counts none, and
 * neither do the servers people run themselves.
 */
export function mostTools(provider: ModelProvider | undefined, modelId: string): number {
  const learned = memory({ baseUrl: provider?.base_url, modelId }).get()?.most
  if (learned !== undefined) return learned
  return !provider ||
    getProviderApiType(provider) === 'anthropic' ||
    isLocalChatServer(provider.provider, provider.base_url) ||
    isOwnServer(provider.base_url)
    ? Infinity
    : HOSTED
}
