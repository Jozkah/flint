/**
 * The one shared, conservative recovery for tool-call argument text the model
 * streamed. Every execution path that recovers a parse-failure goes through
 * `recoverToolArgs` -- Cowork's own loop (`consumeStep`), the SDK repair hook
 * that Chat, Rooms and the main Cowork share (`experimental_repairToolCall`),
 * and subagents (which fall back to `consumeStep`). There is deliberately no
 * second implementation: the trailing-brace, `{}{}` and bad-escape cases all
 * reduce to the same rules here.
 *
 * Conservative on purpose. It recovers exactly one complete leading JSON object
 * and only when everything after it is harmless (whitespace, or a run of
 * unmatched trailing `}` that a model tacked on). Anything else -- a second
 * real object, truncated JSON, an array, a primitive, a value whose inside is
 * malformed, text that isn't JSON -- is left to the caller to refuse. A
 * recovery that "helped" by guessing is worse than a clean refusal: it would
 * run a tool with invented arguments.
 */

const HEX = /[0-9a-fA-F]/

/**
 * Whether a quote whose next character is at `from` ends a JSON string value:
 * what follows it, after whitespace, is the end of input or `,` `}` `]` `:`.
 */
function closesString(raw: string, from: number): boolean {
  let j = from
  while (j < raw.length && /\s/.test(raw[j])) j++
  return j >= raw.length || ',}]:'.includes(raw[j])
}

/**
 * Re-escapes backslashes inside JSON string literals. Small local models emit
 * Windows paths like `C:\Users\name\file.txt` verbatim, where `\U`, `\f`, ...
 * are invalid (or unintended) JSON escapes and the path is corrupted or
 * dropped. A string value that starts like a Windows path (`C:\` or a UNC
 * `\\host`) has every backslash doubled except a genuine `\uXXXX`. In any other
 * string value a valid JSON escape (`\n`, `\t`, `\\`, ...) is kept as the model
 * meant it and only an invalid one is doubled, so file content with real
 * newlines is not turned into a literal `\n`. Run it only on text that already
 * failed to parse (see `recoverToolArgs`, which parses first), so an intended
 * escape in valid JSON is never mangled.
 */
export function sanitizeInvalidJsonEscapes(raw: string): string {
  let out = ''
  let inString = false
  // The string being scanned starts like a Windows path: each backslash in it
  // is a separator.
  let pathLike = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (!inString) {
      if (ch === '"') {
        inString = true
        pathLike = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw.slice(i + 1, i + 4))
      }
      out += ch
      continue
    }
    if (ch === '\\') {
      const isUnicode =
        raw[i + 1] === 'u' &&
        HEX.test(raw[i + 2] ?? '') &&
        HEX.test(raw[i + 3] ?? '') &&
        HEX.test(raw[i + 4] ?? '') &&
        HEX.test(raw[i + 5] ?? '')
      if (isUnicode) {
        out += raw.slice(i, i + 6)
        i += 5
      } else if (raw[i + 1] === '"' && !closesString(raw, i + 2)) {
        // An escaped quote inside the value. Kept as the escape it is, and
        // the quote consumed with it so it does not end the string: without
        // this the scan left the string here and copied every later
        // backslash in the value through undoubled (Jozkah/jan#85). A `\"`
        // that is followed by what ends a value is a trailing path separator
        // instead, handled below like any other literal backslash.
        out += '\\"'
        i += 1
      } else if (!pathLike && '\\/bfnrt'.includes(raw[i + 1] ?? '\u0000')) {
        // A valid escape in prose or content: kept as written.
        out += raw.slice(i, i + 2)
        i += 1
      } else {
        out += '\\\\'
      }
      continue
    }
    if (ch === '"') inString = false
    out += ch
  }
  return out
}

/**
 * The text of the first complete top-level JSON object in `text`, found by a
 * quote/escape-aware brace-depth scan, or undefined when the braces never
 * balance (a truncated object). Braces inside string literals -- including a
 * path or a snippet of code the model put in a `content` field -- do not count.
 */
export function firstJsonObject(text: string): string | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1)
  }
  return undefined
}

/** Parse `s` into a plain object, or undefined for non-object / unparseable. */
function asPlainObject(s: string): Record<string, unknown> | undefined {
  for (const candidate of [s, sanitizeInvalidJsonEscapes(s)]) {
    try {
      const v = JSON.parse(candidate)
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        return v as Record<string, unknown>
      }
    } catch {
      // try the escape-repaired spelling next
    }
  }
  return undefined
}

/**
 * Recover a tool call's arguments object from raw streamed text.
 *
 * Returns the parsed object, or undefined when nothing usable is present so the
 * caller keeps refusing. The order of attempts is from most to least aggressive:
 *  1. parse the whole text as-is (the common, well-formed case -- returned
 *     unchanged, so valid paths/escapes are never touched);
 *  2. parse the whole text after re-escaping bad backslashes (the Windows-path
 *     case);
 *  3. take the first complete leading object and accept it ONLY when the
 *     remainder is whitespace plus a run of unmatched trailing `}` (the stray
 *     brace case, e.g. `{"path":"…"}}`).
 *
 * Case 3 is what keeps `{}{}` and `{"a":1}{"b":2}` refused: their remainder is
 * another real object, not trailing junk, so no object is returned and the call
 * is refused as a whole.
 */
export function recoverToolArgs(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string') {
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined

  // 1 + 2: the whole text is one object (plain, or after escape repair).
  const whole = asPlainObject(trimmed)
  if (whole) return whole

  // 3: exactly one complete leading object, nothing but harmless trailing junk.
  const first = firstJsonObject(trimmed)
  if (first) {
    const rest = trimmed.slice(first.length)
    if (/^[}\s]*$/.test(rest)) {
      const object = asPlainObject(first)
      if (object) return object
    }
  }

  // 4: spellings that change no content: a markdown fence around the object, a
  // comma before a closing brace, Python's True/False/None. Never a repair that
  // would have to guess a value, so truncated text, single-quoted strings and
  // unquoted keys are still refused.
  const loosened = loosenJsonLiterals(stripCodeFence(trimmed) ?? trimmed)
  return loosened === trimmed ? undefined : asPlainObject(loosened)
}

/** The text inside a markdown fence that wraps all of `text`, without the fence and its language tag. */
export function stripCodeFence(text: string): string | undefined {
  const t = text.trim()
  if (t.length < 6 || !t.startsWith('```') || !t.endsWith('```')) return undefined
  let body = t.slice(3, -3)
  const newline = body.indexOf('\n')
  if (newline >= 0 && /^[A-Za-z0-9]*$/.test(body.slice(0, newline).trim())) {
    body = body.slice(newline + 1)
  }
  return body.trim()
}

/**
 * Outside JSON strings: drop a comma that directly precedes `}` or `]`, and
 * spell Python's `True`/`False`/`None` as JSON. Text without those is returned
 * as it came.
 */
export function loosenJsonLiterals(text: string): string {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') {
      inStr = true
    } else if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (text[j] === '}' || text[j] === ']') continue
    } else if (/[A-Za-z]/.test(c)) {
      let j = i
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++
      const word = text.slice(i, j)
      out += word === 'True' ? 'true' : word === 'False' ? 'false' : word === 'None' ? 'null' : word
      i = j - 1
      continue
    }
    out += c
  }
  return out
}

/**
 * Thin, backward-compatible name for `recoverToolArgs` for the Chat repair hook
 * and its tests. Same conservative rules, `null` instead of `undefined`.
 */
export function repairToolArgs(raw: string): Record<string, unknown> | null {
  return recoverToolArgs(raw) ?? null
}

/** Whether a call's arguments are all there: an object cut short is not JSON. */
export function isWholeObject(input: string): boolean {
  const text = input.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}
