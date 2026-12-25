/**
 * Recover tool calls a model wrote as plain text.
 *
 * A server normally turns a model's native tool-call syntax into structured
 * `tool_calls`. When it cannot (an unrecognised template, a family it has no
 * parser for, a call to a tool it was not told of) the markup arrives as
 * ordinary text and no tool runs. These parsers cover the common families:
 *
 *   - Hermes / Qwen 2.5:  <tool_call>{"name":"x","arguments":{...}}</tool_call>
 *   - Qwen3-Coder:        <tool_call><function=x><parameter=k>v</parameter></function></tool_call>,
 *                         often without the first tag
 *   - Llama 3.1:          <function=x>{...}</function>, or <|python_tag|>{"name":"x","parameters":{...}}
 *   - GLM 4.x:            <tool_call>x<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>
 *   - MiniMax, DeepSeek:  <invoke name="x"><parameter name="k">v</parameter></invoke>
 *   - Mistral:            [TOOL_CALLS][{"name":"x","arguments":{...}}] or [TOOL_CALLS]x[ARGS]{...}
 *   - DeepSeek, Kimi, gpt-oss: the same between tokens of their own
 *   - Gemma:              a ```tool_code fenced block holding x(k="v")
 *   - Llama 3.2 and many small models: a reply that is nothing but {"name":"x","parameters":{...}}
 */
import { firstJsonObject, recoverToolArgs } from '@/lib/toolCallRepair'

export interface TextToolCall {
  name: string
  /** As the model wrote them where they cannot be read: the call is then to be refused. */
  args: Record<string, unknown> | string
}

/** Calls, and the text that followed them. */
export interface Found {
  calls: TextToolCall[]
  rest: string
}

/** The tools on offer, with the JSON-schema `type` of their arguments, to coerce XML-style string values. */
export type ArgTypes = Record<string, Record<string, string | undefined>>

/** Strings that begin a tool-call block in any supported family. */
export const TOOL_CALL_MARKERS = [
  '<tool_call>',
  '<function=',
  '<invoke name=',
  '<function_calls>',
  '<minimax:tool_call>',
  '<｜DSML｜',
  '<｜｜DSML｜｜',
  '[TOOL_CALLS]',
  '<|python_tag|>',
  '<|tool_calls_section_begin|>',
  '<|tool_call_begin|>',
  '<｜tool▁calls▁begin｜>',
  '<｜tool▁call▁begin｜>',
  '<|start|>assistant',
  '<|channel|>',
  'commentary to=functions.',
  'analysis to=functions.',
  'to=functions.',
  '```tool_code',
]

/** Families that differ from Mistral's only in the tokens around a name and its JSON. */
const TOKENS: [RegExp, string][] = [
  // Kimi.
  [/<\|tool_call_begin\|>\s*(?:functions\.)?([\w.-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>/g, '[TOOL_CALLS]$1[ARGS]'],
  [/<\|tool_calls_section_(?:begin|end)\|>|<\|tool_call_end\|>/g, ''],
  // DeepSeek up to V3.1.
  [/<｜tool▁call▁begin｜>\s*(?:function<｜tool▁sep｜>)?([\w.-]+)\s*(?:<｜tool▁sep｜>)?\s*(?:```json)?/g, '[TOOL_CALLS]$1[ARGS]'],
  [/```\s*<｜tool▁call▁end｜>|<｜tool▁call▁end｜>|<｜tool▁calls▁(?:begin|end)｜>/g, ''],
  // gpt-oss, whose tokens some servers leave out.
  [/(?:<\|start\|>)?(?:assistant)?(?:<\|channel\|>)?(?:analysis|commentary) to=(?:functions\.)?([\w.-]+)\s*(?:<\|constrain\|>)?(?:json|code)?\s*(?:<\|message\|>)?/g, '[TOOL_CALLS]$1[ARGS]'],
  [/(?:<\|start\|>assistant )?to=(?:functions\.)?([\w.-]+)<\|channel\|>\w+\s*(?:<\|constrain\|>)?\w*<\|message\|>/g, '[TOOL_CALLS]$1[ARGS]'],
  [/<\|call\|>/g, ''],
  // DeepSeek from V3.2 on.
  [/<(\/?)｜+DSML｜+/g, '<$1'],
]

/** Length of the longest suffix of `text` that is a proper prefix of a marker. */
export function partialMarkerLength(text: string): number {
  let longest = 0
  for (const marker of TOOL_CALL_MARKERS) {
    const max = Math.min(marker.length - 1, text.length)
    for (let n = max; n > longest; n--) {
      if (marker.startsWith(text.slice(text.length - n))) {
        longest = n
        break
      }
    }
  }
  return longest
}

/** Index of the first marker in `text` from `from` on, or -1. */
export function findMarker(text: string, from = 0): number {
  let best = -1
  for (const marker of TOOL_CALL_MARKERS) {
    const i = text.indexOf(marker, from)
    if (i !== -1 && (best === -1 || i < best)) best = i
  }
  return best
}

/** Whether `text` ends inside of a code block. */
const endsInBlock = (text: string): boolean => text.split('```').length % 2 === 0

/** Whether it ends inside of code within a line. */
function endsInInlineCode(text: string): boolean {
  const line = text.slice(text.lastIndexOf('\n') + 1)
  return line.replace(/```/g, '').split('`').length % 2 === 0
}

/** How a reply begins that is nothing but code. */
const CODE_OPENS = /^\s*`{1,3}[\w-]*\s*/

/** A place where a call may begin: among words, in a reply that is nothing but code, or in a code block after words. */
export type CallPlace = { at: number; within: 'words' | 'code' | 'block' }

/**
 * The first such place in `text` from `from` on, or null. A call in inline code
 * is none: there an answer says what a call looks like.
 */
export function findCall(text: string, from = 0): CallPlace | null {
  for (let at = findMarker(text, from); at !== -1; at = findMarker(text, at + 1)) {
    const before = text.slice(0, at)
    const inBlock = endsInBlock(before)
    if (!inBlock && !endsInInlineCode(before)) return { at, within: 'words' }
    if (CODE_OPENS.exec(before)?.[0] === before) return { at, within: 'code' }
    if (inBlock) return { at, within: 'block' }
  }
  return null
}

/** Whether a reply has but opened code so far, and a call may follow. */
export function onlyOpensCode(text: string): boolean {
  const opening = CODE_OPENS.exec(text)
  if (!opening) return false
  const inside = text.slice(opening[0].length)
  return partialMarkerLength(inside) === inside.length
}

const FENCES = ['', '```', '```json']
const OPENINGS = ['{', '[{', '{"type":"function",', '[{"type":"function",']
const ARGUMENTS = ['arguments', 'parameters', 'args']

/**
 * Whether a reply that begins with `text` is one of JSON calls to `names` and
 * nothing else; undefined while that cannot be told.
 */
export function beginsAsCall(text: string, names: Iterable<string>): boolean | undefined {
  const start = text.replace(/\s+/g, '')
  if (start && !/^[`{[]/.test(start)) return false
  let open = false
  for (const name of names) {
    for (const fence of FENCES) {
      for (const opening of OPENINGS) {
        for (const key of ARGUMENTS) {
          const head = `${fence}${opening}"name":"${name}","${key}":`
          if (start.startsWith(head)) return true
          open ||= head.startsWith(start)
        }
      }
    }
  }
  return open ? undefined : false
}

/** The calls of a reply that is nothing else; null for any other. */
export function parseBareCalls(text: string): Found | null {
  const found = jsonCalls(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
  return found?.rest === '' ? found : null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What a call passes, read the way every other call's arguments are. */
const argsOf = (written: string): TextToolCall['args'] =>
  written.trim() ? recoverToolArgs(written) ?? written : {}

function asCall(value: unknown): TextToolCall | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const fn =
    record.function && typeof record.function === 'object'
      ? (record.function as Record<string, unknown>)
      : record
  const name = fn.name
  if (typeof name !== 'string' || name.length === 0) return null
  const args: unknown = fn.arguments ?? fn.parameters ?? fn.args ?? {}
  return { name, args: argsOf(typeof args === 'string' ? args : JSON.stringify(args)) }
}

/** A call of which only the name can be read: what it passes is broken, or cut short. */
function brokenCall(text: string): TextToolCall | null {
  const head = /^\[?\s*\{\s*"name"\s*:\s*"([^"\\]+)"\s*,\s*"(?:arguments|parameters|args)"\s*:\s*/.exec(text)
  return head && { name: head[1], args: argsOf(text.slice(head[0].length)) }
}

/** Calls written as JSON, one after the other or as a list. */
function jsonCalls(text: string): Found | null {
  const calls: TextToolCall[] = []
  let rest = text.trim().replace(/^\[\s*/, '')
  while (rest.startsWith('{')) {
    // Where the object never ends, all that is left belongs to it.
    const written = firstJsonObject(rest) ?? rest.split('</tool_call>')[0]
    const call = asCall(recoverToolArgs(written)) ?? brokenCall(written)
    if (!call) return null
    calls.push(call)
    // A brace too many is harmless.
    rest = rest.slice(written.length).replace(/^[\s,;\]}]+/, '')
  }
  return { calls, rest }
}

function coerce(value: string, type: string | undefined): unknown {
  switch (type) {
    case 'integer':
    case 'number':
    case 'boolean':
    case 'array':
    case 'object': {
      const parsed = parseJson(value.trim())
      return parsed === undefined ? value : parsed
    }
    default:
      return value
  }
}

/** What was read of arguments that were cut short, without the last brace: nobody may take it for all. */
const cutShort = (args: Record<string, unknown>) => JSON.stringify(args).slice(0, -1)

/**
 * <function=x><parameter=k>v</parameter></function>, or the same with
 * <invoke name="x"> and <parameter name="k">; Llama puts a JSON object inside.
 */
function taggedCall(text: string, types: ArgTypes): Found | null {
  const head = /^<(?:function=([^>\s]+)|invoke name="([^"]+)"[^>]*)>\s*/.exec(text)
  if (!head) return null
  const name = head[1] ?? head[2]
  const close = head[1] ? '</function>' : '</invoke>'
  let rest = text.slice(head[0].length)
  const args: Record<string, unknown> = {}
  if (rest.startsWith('{')) {
    const written = firstJsonObject(rest) ?? rest.split(close)[0]
    return { calls: [{ name, args: argsOf(written) }], rest: rest.slice(written.length).replace(/^[\s}]+/, '') }
  }
  for (;;) {
    const param = /^\s*<parameter(?:=([^>\s]+)| name="([^"]+)"([^>]*))>/.exec(rest)
    if (!param) break
    const value = rest.slice(param[0].length)
    let end = value.indexOf('</parameter>')
    let after = end + '</parameter>'.length
    // Models leave the last one open.
    if (end === -1) after = end = value.indexOf(close)
    if (end === -1) break
    const key = param[1] ?? param[2]
    // The template wraps each value in newlines; the value itself is verbatim.
    const raw = value.slice(0, end).replace(/^\n/, '').replace(/\n$/, '')
    const isText = /string="(true|false)"/.exec(param[3] ?? '')
    args[key] = coerce(raw, isText ? (isText[1] === 'true' ? 'string' : 'object') : types[name]?.[key])
    rest = value.slice(after)
  }
  rest = rest.trimStart()
  if (rest.startsWith('</')) return { calls: [{ name, args }], rest }
  // Words come next where an answer only names the tag.
  if (!rest.startsWith('<parameter') && !'<parameter'.startsWith(rest)) return null
  return { calls: [{ name, args: cutShort(args) }], rest: '' }
}

/** GLM: name<arg_key>k</arg_key><arg_value>v</arg_value>... */
function parseArgKeyValue(text: string, types: ArgTypes): Found | null {
  const body = text.split('</tool_call>')[0]
  const name = body.split('<arg_key>')[0].trim()
  if (!/^[A-Za-z_][\w.-]*$/.test(name)) return null
  // An answer may end with a word about the tag.
  if (body === text && name === body.trim() && !(name in types)) return null
  const args: Record<string, unknown> = {}
  const whole = body.split('<arg_key>').length === body.split('</arg_value>').length
  const re =
    /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const key = m[1].trim()
    args[key] = coerce(m[2], types[name]?.[key])
  }
  return { calls: [{ name, args: whole ? args : cutShort(args) }], rest: text.slice(body.length) }
}

/** Split `text` on top-level commas, leaving quoted strings and brackets whole. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let current = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && i + 1 < text.length) current += text[++i]
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (quote || depth !== 0) return []
  if (current.trim()) parts.push(current)
  return parts
}

/** A Python literal as a JS value; undefined when it is not a plain literal. */
function pythonLiteral(raw: string): unknown {
  const text = raw.trim()
  if (text === 'True') return true
  if (text === 'False') return false
  if (text === 'None') return null
  const quoted = /^(["'])([\s\S]*)\1$/.exec(text)
  if (quoted) {
    const inner = quoted[2]
    if (quoted[1] === '"') {
      const json = parseJson(text)
      if (typeof json === 'string') return json
    }
    // One pass, so `\\n` stays a backslash and an n, not a newline.
    return inner.replace(/\\(.)/g, (_m, c: string) =>
      c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : /["'\\]/.test(c) ? c : _m
    )
  }
  const direct = parseJson(text)
  if (direct !== undefined) return direct
  // Lists and dicts written with Python quoting and constants.
  if (text.startsWith('[') || text.startsWith('{')) {
    return parseJson(
      text
        .replace(/'/g, '"')
        .replace(/\bTrue\b/g, 'true')
        .replace(/\bFalse\b/g, 'false')
        .replace(/\bNone\b/g, 'null')
    )
  }
  return undefined
}

/** Gemma: one or more `name(key=value, ...)` lines inside a ```tool_code fence. */
function parseToolCode(body: string): TextToolCall[] | null {
  const calls: TextToolCall[] = []
  for (const line of body.split('\n')) {
    let code = line.trim()
    if (!code) continue
    // The template sometimes has the model print the result of the call.
    const printed = /^print\(([\s\S]*)\)$/.exec(code)
    if (printed) code = printed[1].trim()
    const m = /^(?:[A-Za-z_][\w]*\.)*([A-Za-z_][\w]*)\(([\s\S]*)\)$/.exec(code)
    if (!m) return null
    const args: Record<string, unknown> = {}
    for (const part of splitTopLevel(m[2])) {
      const eq = /^\s*([A-Za-z_]\w*)\s*=(?!=)([\s\S]*)$/.exec(part)
      if (!eq) return null
      const value = pythonLiteral(eq[2])
      if (value === undefined) return null
      args[eq[1]] = value
    }
    calls.push({ name: m[1], args })
  }
  return calls.length > 0 ? calls : null
}

/** Every call at the start of `text` that stands in tags. */
function taggedCalls(text: string, types: ArgTypes): Found {
  const calls: TextToolCall[] = []
  let rest = text
  for (;;) {
    // Tags around calls, and what closes the one before.
    rest = rest.replace(/^(?:\s|<\/[\w:]*>?|<(?:function_calls|tool_calls|minimax:tool_call)>)+/, '')
    const inner = rest.replace(/^<tool_call>\s*/, '')
    let found = taggedCall(inner, types)
    // An unclosed block is accepted: some templates end on EOS.
    if (!found && inner !== rest) {
      found = /^[{[]/.test(inner) ? jsonCalls(inner) : parseArgKeyValue(inner, types)
    }
    if (!found?.calls.length) return { calls, rest: rest.trim() }
    calls.push(...found.calls)
    rest = found.rest
  }
}

/** Mistral from v11 on: name[ARGS]{...}, each call behind a marker of its own. */
function headedCalls(text: string): Found {
  const calls: TextToolCall[] = []
  let rest = text
  for (;;) {
    const head =
      /^\[TOOL_CALLS\]\s*([A-Za-z_][\w.-]*)(?:\[CALL_ID\][\w-]*)?\s*(?:\[ARGS\]\s*(?=\{|\[TOOL_CALLS\]|$)|(?=\{))/.exec(rest)
    if (!head) return { calls, rest }
    const written = rest.slice(head[0].length)
    // Nothing at all is written for a call that passes nothing.
    const object = written.startsWith('{') ? firstJsonObject(written) ?? written : ''
    calls.push({ name: head[1], args: argsOf(object) })
    rest = written.slice(object.length).replace(/^[\s}]+/, '')
  }
}

function read(text: string, types: ArgTypes): Found | null {
  let start = text.trimStart()
  if (/^(?:<[|｜]|commentary |analysis |to=)/.test(start)) {
    start = TOKENS.reduce((said, [token, plain]) => said.replace(token, plain), start)
    // What stands before the first call is a thought that leaked with it.
    start = start.slice(Math.max(0, start.indexOf('[TOOL_CALLS]'))).trimStart()
  }

  if (start.startsWith('[TOOL_CALLS]')) {
    const list = start.slice('[TOOL_CALLS]'.length).trim()
    return /^[{[]/.test(list) ? jsonCalls(list) : headedCalls(start)
  }

  if (start.startsWith('```tool_code')) {
    const afterMarker = start.slice('```tool_code'.length)
    const end = afterMarker.indexOf('```')
    // An unclosed fence is accepted: the model may stop on EOS after the call.
    const body = end === -1 ? afterMarker : afterMarker.slice(0, end)
    const calls = parseToolCode(body)
    if (!calls) return null
    return {
      calls,
      rest: end === -1 ? '' : afterMarker.slice(end + 3).trim(),
    }
  }

  if (start.startsWith('<|python_tag|>')) {
    const body = start.slice('<|python_tag|>'.length)
    return jsonCalls(body.replace(/<\|(?:eom_id|eot_id)\|>\s*$/, ''))
  }

  return taggedCalls(start, types)
}

/**
 * Parse text that begins at a tool-call marker. Returns the calls and any text
 * that followed them, or null when the text is no call at all.
 */
export function parseTextToolCalls(text: string, types: ArgTypes = {}): Found | null {
  const found = read(text, types)
  return found?.calls.length ? found : null
}
