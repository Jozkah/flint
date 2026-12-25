import { describe, it, expect } from 'vitest'
import { normalizeLatex } from '@/lib/normalizeLatex'

describe('normalizeLatex keeps code verbatim', () => {
  it.each([
    ['tilde fence', '~~~sh\nprintf "$100"\n\\(literal\\)\na**b**c\n~~~'],
    [
      'long backtick fence with an inner fence',
      '````md\n```sh\n$100\n```\n\\(literal\\)\na**b**c\n````',
    ],
    ['unfinished backtick fence', '```sh\nprintf "$100"\n\\(literal\\)\na**b**c'],
    ['unfinished tilde fence', '~~~sh\nprintf "$100"\n\\(literal\\)\na**b**c'],
    ['longer closing fence', '~~~sh\n$100\n~~~~\n'],
    ['multi-backtick code span', 'Use ``literal ` $100 \\(x\\) a**b**c`` here.'],
    ['multiline code span', 'Use `$100\n\\(x\\)` here.'],
    ['ordinary backtick fence', '```sh\n$100\n\\(x\\)\n```'],
    ['ordinary inline code', 'Use `$100 \\(x\\)` here.'],
  ])('keeps %s unchanged', (_, content) => {
    expect(normalizeLatex(content)).toBe(content)
  })

  it.each(['a \uE000L0\uE000 b', 'a\n\uE000L3\uE000\nb', 'a \uE000C0\uE000 b'])(
    'leaves text that looks like its own placeholder alone: %j',
    (text) => expect(normalizeLatex(text)).toBe(text)
  )

  it.each([
    'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    'https://a.example/_next/x?_a=1',
    '[[cite:a.example/_next/x]]',
  ])('keeps the address %s unchanged', (url) => {
    expect(normalizeLatex(`See ${url} and **this**,`)).toContain(url)
  })

  it('still closes bold text that ends in a link before a letter', () => {
    expect(normalizeLatex('**[文档](https://a.example/b_c)**是')).toContain(')\u200B**是')
  })

  it('still normalizes math outside a code fence', () => {
    expect(normalizeLatex('~~~sh\n$100\n~~~\n\\(x\\) costs $200')).toBe(
      '~~~sh\n$100\n~~~\n$x$ costs \\$200'
    )
  })
})
