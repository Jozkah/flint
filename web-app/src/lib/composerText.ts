/**
 * The text of the message box and the document its editor shows, each made
 * from the other. What is typed or pasted is what is sent and shown, character
 * for character: a line of the box is a line of the text, and what is drawn as
 * bold, a list or code is written exactly as it was read. The editor's own
 * Markdown is not: it puts a blank line behind every line, `&nbsp;` into empty
 * ones, escapes punctuation, and sent `__init__` as `**init**`.
 */
import {
  Extension,
  markInputRule,
  textblockTypeInputRule,
  wrappingInputRule,
  type JSONContent,
} from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import StarterKit from '@tiptap/starter-kit'

/** What the box can draw: only what its text can say and give back. */
export const ComposerKit = StarterKit.configure({
  horizontalRule: false,
  underline: false,
  // `main.py` is no address, and a link keeps its target when its text is
  // changed: an address stays the text it is.
  link: { autolink: false },
})

type Mark = NonNullable<JSONContent['marks']>[number]

const DELIMITERS: Record<string, string> = {
  bold: '**',
  italic: '*',
  strike: '~~',
}
/** The marks written around a text; on a tie the first is the outer one. */
const AROUND = [...Object.keys(DELIMITERS), 'link']

const markOf = (node: JSONContent, type: string) =>
  node.marks?.find((mark) => mark.type === type)

const longestRun = (text: string, of: RegExp) =>
  Math.max(0, ...(text.match(of) ?? []).map((run) => run.length))

function nodeText(node: JSONContent): string {
  if (node.type === 'hardBreak') return '\n'
  const text = node.text ?? ''
  if (!markOf(node, 'code')) return text
  const fence = '`'.repeat(longestRun(text, /`+/g) + 1)
  const pad = /^`|`$/.test(text) ? ' ' : ''
  return fence + pad + text + pad + fence
}

/** `text` with `mark` written around it, blanks at its ends left outside. */
function marked(text: string, mark: Mark): string {
  const [, before, core, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!
  const { href, title } = mark.attrs ?? {}
  if (!core || (mark.type === 'link' && href === core)) return text
  const around = DELIMITERS[mark.type]
  const [open, close] = around
    ? [around, around]
    : ['[', `](${href}${title ? ` "${title}"` : ''})`]
  return before + open + core + close + after
}

/** The text of one line's nodes, with the marks not yet `written`. */
function lineText(nodes: JSONContent[] = [], written: string[] = []): string {
  let out = ''
  for (let at = 0; at < nodes.length; ) {
    // The mark that reaches furthest from here goes around the others.
    let widest: Mark | undefined
    let end = at
    for (const type of AROUND.filter((t) => !written.includes(t))) {
      const mark = JSON.stringify(markOf(nodes[at], type))
      let to = at
      while (mark && to < nodes.length && JSON.stringify(markOf(nodes[to], type)) === mark) to++
      if (to > end) [widest, end] = [markOf(nodes[at], type), to]
    }
    if (widest) {
      const inner = lineText(nodes.slice(at, end), [...written, widest.type])
      out += marked(inner, widest)
      at = end
    } else out += nodeText(nodes[at++])
  }
  return out
}

/** The lines of a list item behind its marker, those after the first below it. */
const itemLines = (item: JSONContent, marker: string) =>
  (item.content ?? [])
    .flatMap(blockLines)
    .map((line, i) => (i === 0 ? marker : line && ' '.repeat(marker.length)) + line)

function blockLines(block: JSONContent): string[] {
  const nodes = block.content ?? []
  switch (block.type) {
    case 'codeBlock': {
      const code = nodes.map((node) => node.text ?? '').join('')
      const fence = '`'.repeat(Math.max(3, longestRun(code, /^`{3,}/gm) + 1))
      const language = block.attrs?.language ?? ''
      return [fence + language, ...code.split('\n'), fence]
    }
    case 'heading':
      return [`${'#'.repeat(block.attrs?.level ?? 1)} ${lineText(nodes)}`]
    case 'blockquote':
      return nodes.flatMap(blockLines).map((line) => (line ? `> ${line}` : '>'))
    case 'bulletList':
      return nodes.flatMap((item) => itemLines(item, '- '))
    case 'orderedList':
      return nodes.flatMap((item, i) =>
        itemLines(item, `${(block.attrs?.start ?? 1) + i}. `)
      )
    default:
      return [lineText(nodes)]
  }
}

const isEmptyLine = (block: JSONContent) =>
  block.type === 'paragraph' && !block.content?.length

/** The text of the box: one line for each of its lines. */
export function composerText(doc: JSONContent): string {
  const blocks = doc.content ?? []
  // The editor keeps an empty line below a list, a quote or code, to go on in.
  const spare =
    blocks.length > 1 &&
    isEmptyLine(blocks[blocks.length - 1]) &&
    blocks[blocks.length - 2].type !== 'paragraph'
  return (spare ? blocks.slice(0, -1) : blocks).flatMap(blockLines).join('\n')
}

/** The text of blocks taken from a web page, which stand apart there. */
export const pageText = (blocks: JSONContent[]) =>
  blocks.map((block) => blockLines(block).join('\n')).join('\n\n')

const LINE_END = /\r\n?|\n/

const plainLine = (text: string): JSONContent => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text }] : [],
})

export const codeBlock = (code: string, language?: string): JSONContent => ({
  type: 'codeBlock',
  attrs: { language: language || null },
  content: [{ type: 'text', text: code }],
})

/** `text` as lines of the box, nothing in it drawn as anything else. */
export const plainLines = (text: string) => text.split(LINE_END).map(plainLine)

const markdown = new MarkdownManager({ extensions: [ComposerKit] })

const reads = (block: JSONContent, lines: string[]) =>
  blockLines(block).join('\n') === lines.join('\n')

/**
 * `node` without the links made of plain addresses: such a link would keep its
 * target when the address is changed.
 */
function unlinked(node: JSONContent): JSONContent {
  const linked = (mark: Mark) =>
    mark.type === 'link' && mark.attrs?.href === node.text
  return {
    ...node,
    ...(node.marks && { marks: node.marks.filter((mark) => !linked(mark)) }),
    ...(node.content && { content: node.content.map(unlinked) }),
  }
}

/** A line as what it is written as, where writing that gives back the line. */
function readLine(line: string): JSONContent {
  // Nothing in it that could mark anything up.
  if (!/[*`~[]|^(?:#|>|-|\d)/.test(line)) return plainLine(line)
  const [block, ...more] = markdown.parse(line).content ?? []
  const same = block && !more.length && reads(block, [line])
  return same ? unlinked(block) : plainLine(line)
}

/** Whether `next` goes on with the list or quote `block`. */
function goesOn(block: JSONContent | undefined, next: JSONContent): boolean {
  if (block?.type !== next.type) return false
  if (next.type === 'orderedList') {
    const at = (block?.attrs?.start ?? 1) + (block?.content?.length ?? 0)
    return next.attrs?.start === at
  }
  return next.type === 'bulletList' || next.type === 'blockquote'
}

/** `text` as the box shows it, formatted where that gives back the text. */
export function composerDoc(text: string): JSONContent {
  const lines = text.split(LINE_END)
  const content: JSONContent[] = []
  for (let i = 0; i < lines.length; i++) {
    const [, fence, language] = /^(`{3,})([^`\s]*)$/.exec(lines[i]) ?? []
    const end = fence ? lines.indexOf(fence, i + 1) : -1
    const code = codeBlock(lines.slice(i + 1, end).join('\n'), language)
    if (end > i + 1 && reads(code, lines.slice(i, end + 1))) {
      content.push(code)
      i = end
      continue
    }
    const next = readLine(lines[i])
    const last = content[content.length - 1]
    if (goesOn(last, next)) last.content = [...last.content!, ...next.content!]
    else content.push(next)
  }
  const doc = { type: 'doc', content }
  // An empty line below a list at the end would pass for the editor's own.
  return composerText(doc) === lines.join('\n')
    ? doc
    : { type: 'doc', content: lines.map(plainLine) }
}

/**
 * The typing shortcuts that would be written another way than they are typed
 * (`__x__`, `_x_`, `* x`, `+ x`, `~~~`), reduced to the way they are written.
 */
export const ComposerShortcuts = Extension.create({
  name: 'composerShortcuts',
  addInputRules() {
    const { marks, nodes } = this.editor.schema
    return [
      markInputRule({
        find: /(?:^|\s)(\*\*(?!\s+\*\*)((?:[^*]+))\*\*(?!\s+\*\*))$/,
        type: marks.bold,
      }),
      markInputRule({
        find: /(?:^|\s)(\*(?!\s+\*)((?:[^*]+))\*(?!\s+\*))$/,
        type: marks.italic,
      }),
      wrappingInputRule({ find: /^(-)\s$/, type: nodes.bulletList }),
      wrappingInputRule({ find: /^>\s$/, type: nodes.blockquote }),
      textblockTypeInputRule({
        find: /^```([a-z]+)?[\s\n]$/,
        type: nodes.codeBlock,
        getAttributes: (match) => ({ language: match[1] }),
      }),
    ]
  },
})

/** The library's own shortcuts that are written as they are typed. */
export const PLAIN_SHORTCUTS = ['code', 'strike', 'heading', 'orderedList']

/**
 * The draft to put back after a refused send, or null when the user has typed
 * something new since. `now` is the composer's draft as last rendered: the
 * clear after the send may not have rendered yet, so the sent draft itself
 * still counts as untouched.
 */
export function refusedDraftToRestore(
  now: string,
  sentRaw: string
): string | null {
  return !now || now === sentRaw ? sentRaw : null
}
