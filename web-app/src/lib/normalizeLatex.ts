// Prepares a model's markdown for remark-math: bracket math becomes dollar math,
// prices stay prices, and emphasis next to punctuation parses. Shared by the
// desktop (RenderMarkdown) and the phone (mobile/ui/markdown.tsx).

const ZWSP = '​'

// "word**,**" is neither left- nor right-flanking per CommonMark, so the markers
// render literally; a ZWSP just inside restores flanking (U+200B is treated as
// non-punctuation). Runs after math/code are masked, so '_'/'*' subscripts never
// get a ZWSP — that made KaTeX warn "Unrecognized Unicode character 8203".
const fixFlanking = (s: string): string =>
  s
    .replace(/([\p{L}\p{N}])(\*\*?|__?)(?=[^\s\p{L}\p{N}*_])/gu, `$1$2${ZWSP}`)
    .replace(/([^\s\p{L}\p{N}*_])(\*\*?|__?)(?=[\p{L}\p{N}])/gu, `$1${ZWSP}$2`)

// An underscore in an address is part of it: `Rust_(language)` with a ZWSP in it
// is a dead link. Ends before closing punctuation, which `**[a](url)**b` needs.
const ADDRESS = /(https?:\/\/[^\s<>*]*[^\s<>*\p{P}]|\[\[cite:[^\]\s]*)/u

const fixEmphasisFlanking = (s: string): string =>
  s.includes('*') || s.includes('_')
    ? s
        .split(ADDRESS)
        .map((part, i) => (i % 2 ? part : fixFlanking(part)))
        .join('')
    : s

// Placeholder-protection pipeline (adapted from llama.cpp's webui / LibreChat):
// remark-math only parses $…$/$$…$$, so brackets need converting — but converting,
// escaping currency, and fixing emphasis would corrupt each other unless code and
// math are first lifted out as opaque tokens. PUA-delimited tokens are inert to
// every transform here; one that was in the text already stays as it is.
// A fence owns its contents through a matching (or longer) closing fence, or
// EOF for an unfinished response; a shorter nested fence is literal code.
// ~~~ fences, longer fences and multi-backtick spans are all kept verbatim
// (janhq/jan#9364).
function maskCode(input: string, store: string[]): string {
  const save = (code: string) => tok('C', store.push(code) - 1)
  const inline = (text: string): string => {
    const runs = /`+/g
    let result = ''
    let cursor = 0
    let open: RegExpExecArray | null
    while ((open = runs.exec(text)) !== null) {
      const endOfOpen = runs.lastIndex
      let close: RegExpExecArray | null
      while ((close = runs.exec(text)) !== null) {
        if (close[0].length === open[0].length) break
      }
      if (!close) {
        // An unmatched run is prose; a later run can still open a code span.
        runs.lastIndex = endOfOpen
        continue
      }
      result += text.slice(cursor, open.index)
      result += save(text.slice(open.index, runs.lastIndex))
      cursor = runs.lastIndex
    }
    return result + text.slice(cursor)
  }

  const fences = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm
  let result = ''
  let cursor = 0
  let open: RegExpExecArray | null
  while ((open = fences.exec(input)) !== null) {
    const marker = open[1]
    // Backticks in the info string do not form a CommonMark fence.
    if (marker[0] === '`' && open[2].includes('`')) continue
    const closing = new RegExp(
      `^ {0,3}${marker[0]}{${marker.length},}[\\t ]*\\r?$`,
      'gm'
    )
    closing.lastIndex = fences.lastIndex
    const close = closing.exec(input)
    const end = close ? closing.lastIndex : input.length
    result += inline(input.slice(cursor, open.index))
    result += save(input.slice(open.index, end))
    cursor = end
    fences.lastIndex = end
    if (!close) break
  }
  return result + inline(input.slice(cursor))
}
const BRACKET_MATH =
  /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\(.*?\\\))/g
const tok = (kind: 'C' | 'L', n: number) => `\uE000${kind}${n}\uE000`

// Lifts bracket math out as tokens. A bracket opener preceded by another
// backslash is escaped and left alone; checked by hand because regex
// lookbehind is a parse error on WebKit older than 16.4.
const maskBracketMath = (input: string, store: string[]): string => {
  const re = new RegExp(BRACKET_MATH.source, 'g')
  let out = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    if (m[0][0] === '\\' && input[m.index - 1] === '\\') {
      re.lastIndex = m.index + 1
      continue
    }
    out += input.slice(last, m.index) + tok('L', store.push(m[0]) - 1)
    last = m.index + m[0].length
  }
  return out + input.slice(last)
}

/** The next `$` that is not escaped, as the one in \$5 is. */
const nextDollar = (line: string, from: number): number => {
  for (let at = line.indexOf('$', from); at !== -1; at = line.indexOf('$', at + 1)) {
    let slashes = 0
    while (line[at - 1 - slashes] === '\\') slashes++
    if (slashes % 2 === 0) return at
  }
  return -1
}

// Mask genuine inline $…$ math; leave currency/identifiers ($5, a$b) in place.
// Per-line so a stray $ can't swallow the rest.
const maskInlineMath = (content: string, store: string[]): string => {
  if (!content.includes('$')) return content
  return content
    .split('\n')
    .map((line) => {
      if (!line.includes('$')) return line
      let out = ''
      let pos = 0
      while (pos < line.length) {
        const open = nextDollar(line, pos)
        if (open === -1) {
          out += line.slice(pos)
          break
        }
        const close = nextDollar(line, open + 1)
        if (close === -1) {
          out += line.slice(pos)
          break
        }

        const before = open > 0 ? line[open - 1] : ''
        const afterOpen = line[open + 1]
        const beforeClose = open + 1 < close ? line[close - 1] : ''
        const afterClose = close + 1 < line.length ? line[close + 1] : ''

        const empty = close === open + 1
        const gluedLeft = /[A-Za-z0-9_$-]/.test(before)
        const looksMoney =
          /[0-9]/.test(afterOpen) &&
          (/[A-Za-z0-9_$-]/.test(afterClose) || beforeClose === ' ')

        if (empty || gluedLeft || looksMoney) {
          out += line.slice(pos, open + 1)
          pos = open + 1
          continue
        }

        out += line.slice(pos, open)
        store.push(line.slice(open, close + 1))
        out += tok('L', store.length - 1)
        pos = close + 1
      }
      return out
    })
    .join('\n')
}

// Inline math sets fractions in text style, which shrinks a quadratic formula
// to unreadable. A leading \displaystyle gives them display size; it stays
// inline, so the line is only as tall as the fraction needs.
export const inlineFractions = (expr: string): string =>
  /\\[dt]?frac(?![a-zA-Z])/.test(expr) && !/^\s*\\displaystyle(?![a-zA-Z])/.test(expr)
    ? `\\displaystyle ${expr}`
    : expr

/** Inline math as remark-math reads it. One dollar would end at a \$ within it. */
const inlineMath = (expr: string): string => {
  const formula = inlineFractions(expr.trim())
  return formula.includes('$') ? `$$ ${formula} $$` : `$${formula}$`
}

/** The quotes and list items a line stands in, as written at its start. */
const CONTAINERS = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/
/** Brackets a text has escaped, as in \[Your name\] or \[1\]: no math in them. */
const ESCAPED_WORDS = /^\\\[[^\\^_=+*/<>{}|]*\\\]$/

/**
 * Whether math is a block of its own, given what else is on its first and last
 * line. Prices ("$$") a few lines apart are not even math.
 */
const isBlock = (expr: string, opensLine: boolean, closesLine: boolean): boolean => {
  if (expr.startsWith('\\[')) return true
  if (!expr.includes('\n')) return opensLine && closesLine
  const closesAlone = /\n[ \t>]*\$\$$/.test(expr)
  return opensLine
    ? closesLine || closesAlone
    : closesAlone && /^\$\$[ \t]*\r?\n/.test(expr)
}

/**
 * Puts the math back into a line, with the delimiters remark-math knows. Every
 * line of a block stays in the quote or list item the block stands in: a line
 * outside ends that item, and the closing `$$` then opens a formula that takes in
 * the rest of the answer.
 */
const restoreMath = (line: string, math: string[]): string => {
  const [start] = CONTAINERS.exec(line) ?? ['']
  const indent = start.replace(/[^\s>]/g, ' ')
  const quotes = new RegExp(`^(?:[ \\t]*>){0,${indent.split('>').length - 1}}`)
  const parts = line.slice(start.length).split(/\uE000L(\d+)\uE000/)
  const inTable = parts.some((part, i) => i % 2 === 0 && part.includes('|'))
  const isBare = (row: string) => !row.slice(indent.length).trim()

  const rows = [start]
  parts.forEach((part, i) => {
    const row = rows[rows.length - 1]
    const put = (text: string) => void (rows[rows.length - 1] = row + text)
    if (i % 2 === 0) return put(part)

    const expr = math[Number(part)]
    if (expr === undefined) return put(`\uE000L${part}\uE000`)
    const isDollars = expr.startsWith('$$')
    if (expr.startsWith('\\(')) return put(inlineMath(expr.slice(2, -2)))
    if (!isDollars && expr[0] === '$') return put(inlineMath(expr.slice(1, -1)))

    const opensLine = isBare(row)
    const closesLine = !parts.slice(i + 1).join('').trim()
    const alone = opensLine && closesLine
    if (ESCAPED_WORDS.test(expr) && (!alone || /[a-z]{3}/i.test(expr))) return put(expr)
    if (inTable && !isDollars) return put(inlineMath(expr.slice(2, -2)))
    if (!isBlock(expr, opensLine, closesLine))
      return put(expr.includes('\n') ? expr.replace(/\$/g, '\\$') : expr)

    if (opensLine) put('$$')
    else {
      rows[rows.length - 1] = row.trimEnd()
      rows.push(`${indent}$$`)
    }
    expr.slice(2, -2).split('\n').forEach((text, n) => {
      const formula = (n > 0 ? text.replace(quotes, '') : text).trim()
      if (formula) rows.push(indent + formula)
    })
    rows.push(`${indent}$$`, indent)
  })
  if (rows.length > 1 && isBare(rows[rows.length - 1])) rows.pop()
  return rows.join('\n')
}

// Cache for normalized LaTeX content
const latexCache = new Map<string, string>()

export const normalizeLatex = (input: string): string => {
  if (latexCache.has(input)) return latexCache.get(input)!

  const code: string[] = []
  const math: string[] = []

  let s = maskBracketMath(maskCode(input, code), math)

  s = maskInlineMath(s, math)
  s = s.replace(/\\?\$(?=\d)/g, '\\$') // leftover currency renders literally
  s = fixEmphasisFlanking(s)

  s = s.replace(/^.*\uE000L\d+\uE000.*$/gm, (line) => restoreMath(line, math))
  s = s.replace(/\uE000C(\d+)\uE000/g, (whole, n) => code[Number(n)] ?? whole)

  if (latexCache.size > 100) {
    const firstKey = latexCache.keys().next().value || ''
    latexCache.delete(firstKey)
  }
  latexCache.set(input, s)
  return s
}
