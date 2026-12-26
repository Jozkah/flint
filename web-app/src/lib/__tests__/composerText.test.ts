import { describe, expect, it } from 'vitest'
import {
  composerDoc,
  composerText,
  pageText,
  plainLines,
  refusedDraftToRestore,
} from '../composerText'

/** What a document draws a text as: `strong(bold)`, `ul(li(a))`. */
type Node = ReturnType<typeof composerDoc>
const drawn = (node: Node): string => {
  if (node.type === 'text') {
    return (node.marks ?? []).reduce((s, m) => `${m.type}(${s})`, node.text ?? '')
  }
  const inner = (node.content ?? []).map(drawn).join(node.type === 'doc' ? ' | ' : '')
  const plain = node.type === 'doc' || node.type === 'paragraph'
  return plain ? inner : `${node.type}(${inner})`
}

describe('composerDoc', () => {
  it.each([
    ['**Bold** and `code`', 'bold(Bold) and code(code)'],
    ['a *b* ~~c~~ **d *e* f**', 'a italic(b) strike(c) bold(d )bold(italic(e))bold( f)'],
    ['# Title\ntext', 'heading(Title) | text'],
    ['- a\n- b\nEnd', 'bulletList(listItem(a)listItem(b)) | End'],
    ['2. b\n3. c\n5. e', 'orderedList(listItem(b)listItem(c)) | orderedList(listItem(e))'],
    ['> a\n> b', 'blockquote(ab)'],
    ['```js\nconst x = 1\n\n```\nend', 'codeBlock(const x = 1\n) | end'],
    ['**see** https://x.y/a_b', 'bold(see) https://x.y/a_b'],
    // Written another way than it would be: left as it is.
    ['run __init__ and _x_', 'run __init__ and _x_'],
    ['* a\n+ b', '* a | + b'],
    ['a\n\n\nb', 'a |  |  | b'],
    ['  - indented', '  - indented'],
    ['```\nno end', '``` | no end'],
    ['````\nx\n````', '```` | x | ````'],
  ])('draws %j as %s', (text, as) => {
    expect(drawn(composerDoc(text))).toBe(as)
    expect(composerText(composerDoc(text))).toBe(text)
  })

  it('gives back any text, whatever is in it', () => {
    const parts = [
      '*', '**', '_', '__', '`', '``', '```', '~~', '~~~', '# ', '## ', '> ', '- ', '+ ', '* ', '1. ', '12) ',
      '[', ']', '(', ')', '](', '![', '<', '>', '<b>', '</b>', '<!--', '&', '&nbsp;', '&amp;', '\\', '\\*', '|', '---',
      '===', '- [ ] ', '[x]: ', '$$', ':', 'a', 'b c', 'ü', '名前', '🙂', 'مرحبا', 'https://x.y/z_1', 'a@b.cd', 'www.x.com',
      ' ', '  ', '    ', '\t', '\u00a0', '\u200b', '\n', '\n', '\n\n', '0', '1', '-', '.', '#',
    ]
    let seed = 7
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    for (let round = 0; round < 6000; round++) {
      const text = Array.from({ length: 1 + next(14) }, () => parts[next(parts.length)]).join('')
      const read = composerDoc(text)
      expect(composerText(read)).toBe(text)
      expect(composerText({ type: 'doc', content: plainLines(text) })).toBe(text)
    }
  })

  it('reads every kind of line end', () => {
    expect(composerText(composerDoc('a\r\nb\rc\n'))).toBe('a\nb\nc\n')
  })
})

describe('composerText', () => {
  const text = (value: string, ...marks: string[]) => ({
    type: 'text',
    text: value,
    marks: marks.map((type) => ({ type })),
  })
  const line = (...content: Node[]) => ({ type: 'paragraph', content })
  const said = (...content: Node[]) => composerText({ type: 'doc', content })

  it('keeps blanks outside of a mark, and puts the wider mark outside', () => {
    expect(said(line(text(' a ', 'bold'), text('b')))).toBe(' **a** b')
    expect(said(line(text('a ', 'italic'), text('b', 'bold', 'italic'), text(' c', 'italic')))).toBe('*a **b** c*')
    expect(said(line(text(' ', 'bold')))).toBe(' ')
  })

  it('writes code that holds backticks', () => {
    expect(said(line(text('a`b', 'code'), text(' '), text('`', 'code')))).toBe('``a`b`` `` ` ``')
    const code = { type: 'codeBlock', content: [{ type: 'text', text: '```\nx\n```' }] }
    expect(said(code)).toBe('````\n```\nx\n```\n````')
  })

  it('writes a line break as a line break, and nested blocks below their item', () => {
    const item = (...content: Node[]) => ({ type: 'listItem', content })
    const list = (...content: Node[]) => ({ type: 'bulletList', content })
    expect(said(list(item(line(text('a'), { type: 'hardBreak' }, text('- b')))))).toBe('- a\n- b')
    const nested = list(item(line(text('a')), line(), list(item(line(text('b'))))))
    expect(said(nested)).toBe('- a\n\n  - b')
    // A single empty line below a list is the editor's, to go on in.
    expect(said(nested, line())).toBe('- a\n\n  - b')
    expect(said(nested, line(), line())).toBe('- a\n\n  - b\n\n')
  })

  it('writes a link with its target, and an address as itself', () => {
    const link = (value: string, href: string, title?: string) => ({
      type: 'text',
      text: value,
      marks: [{ type: 'link', attrs: { href, title } }],
    })
    expect(said(line(link('page', 'https://x.y', 'T'), text(' '), link('https://x.y', 'https://x.y')))).toBe(
      '[page](https://x.y "T") https://x.y'
    )
  })

  it('sets the blocks of a web page apart', () => {
    expect(pageText([line(text('a')), line(text('b', 'bold'))])).toBe('a\n\n**b**')
  })
})

describe('refusedDraftToRestore', () => {
  it('gives back the draft that was sent', () => {
    const raw = '@chat:long which needle? use chat_read'
    expect(refusedDraftToRestore(raw, raw)).toBe(raw)
    expect(refusedDraftToRestore('', raw)).toBe(raw)
  })
  it('keeps what was typed after the send', () => {
    expect(refusedDraftToRestore('new text', 'old')).toBeNull()
  })
})
