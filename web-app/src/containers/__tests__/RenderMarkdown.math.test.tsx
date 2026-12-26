import { render, cleanup } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { RenderMarkdown } from '../RenderMarkdown'

vi.mock('@i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

Object.assign(navigator, { clipboard: { writeText: vi.fn() } })

afterEach(() => cleanup())

const html = (content: string) => {
  const { container } = render(<RenderMarkdown content={content} />)
  return container
}
const annotations = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('annotation[encoding="application/x-tex"]')).map(
    (a) => a.textContent
  )

describe('RenderMarkdown math', () => {
  it('renders $x^2$ inline', () => {
    const c = html('Area is $x^2$ here.')
    expect(c.querySelector('.katex')).toBeTruthy()
    expect(c.querySelector('.katex-display')).toBeNull()
    expect(annotations(c)).toEqual(['x^2'])
  })

  it('sets inline fractions at display size, and leaves other inline math alone', () => {
    const c = html('So $x = \\frac{-b}{2a}$ and \\(\\frac{1}{2}\\) but $y^2$.')
    expect(annotations(c)).toEqual([
      '\\displaystyle x = \\frac{-b}{2a}',
      '\\displaystyle \\frac{1}{2}',
      'y^2',
    ])
    expect(c.querySelector('.katex-display')).toBeNull()
  })

  it('renders $$...$$ as display math', () => {
    const c = html('Before\n\n$$\\sum_{i=1}^{n} i$$\n\nAfter')
    expect(c.querySelector('.katex-display')).toBeTruthy()
  })

  it('renders \\( \\) inline math', () => {
    const c = html('Value \\(a+b\\) done')
    expect(annotations(c)).toEqual(['a+b'])
    expect(c.querySelector('.katex-display')).toBeNull()
  })

  it('renders \\[ \\] display math', () => {
    const c = html('Text\n\n\\[\\int_0^1 x\\,dx\\]\n\nMore')
    expect(c.querySelector('.katex-display')).toBeTruthy()
  })

  it('renders the quadratic formula', () => {
    const c = html('$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$')
    expect(c.querySelector('.katex-display')).toBeTruthy()
    expect(c.querySelector('.katex-error')).toBeNull()
    expect(c.querySelector('.mfrac')).toBeTruthy()
    expect(c.querySelector('.sqrt')).toBeTruthy()
  })

  it('leaves currency like $5 and $6 as plain text', () => {
    const c = html('It costs $5 and $6 in total.')
    expect(c.querySelector('.katex')).toBeNull()
    expect(c.textContent).toContain('$5 and $6')
  })

  // Many models escape them, which a second backslash undid.
  it.each([
    ['It costs \\$5 and \\$6 in total.', 'costs $5 and $6 in'],
    ['*You have \\$1,157.63, so more by \\$967.63.*', '$1,157.63, so more by $967.63'],
    ['Pay \\$x now or \\$y later.', 'Pay $x now or $y later'],
  ])('leaves escaped currency as plain text (%#)', (content, shown) => {
    const c = html(content)
    expect(c.querySelector('.katex')).toBeNull()
    expect(c.textContent).toContain(shown)
  })

  it.each([
    ['\\(\\$5 \\times 3 = \\$15\\)'],
    ['$\\$5 \\times 3 = \\$15$'],
  ])('takes currency within a formula (%#)', (formula) => {
    const c = html(`1. So ${formula}, and\n2. ${formula}`)
    expect(annotations(c)).toEqual(Array(2).fill('\\$5 \\times 3 = \\$15'))
    expect(c.querySelector('.katex-error, .katex-display')).toBeNull()
    expect(c.textContent).toContain(', and')
  })
})

// A formula that lost its place in the list or quote ended it, and its closing
// fence then opened another one: everything after it was gone.
describe('RenderMarkdown display math and what comes after it', () => {
  const bold = (c: HTMLElement) =>
    Array.from(c.querySelectorAll('[data-streamdown="strong"]')).map((e) => e.textContent)

  it.each<[string, string, number]>([
    ['brackets in a numbered list', '1. One:\n   \\[\n   a=1\n   \\]\n2. **bold**\n3. Three', 3],
    ['brackets on one line in a list', '- One:\n  \\[ a=1 \\]\n- **bold**', 2],
    ['brackets behind the text of an item', '1. One: \\[ a=1 \\]\n2. **bold**', 2],
    ['brackets right behind the marker', '- \\[ a=1 \\]\n- **bold**', 2],
    ['brackets in a list in a list', '- A\n  - B:\n    \\[\n    a=1\n    \\]\n  - **bold**\n- D', 4],
    ['brackets behind tabs', '1. One:\n\t\\[\n\ta=1\n\t\\]\n2. **bold**', 2],
    ['brackets between Windows line ends', '1. One:\r\n   \\[\r\n   a=1\r\n   \\]\r\n2. **bold**', 2],
    ['words of the same item after them', '1. One:\n   \\[\n   a=1\n   \\]\n   so **bold**\n2. Two', 2],
    ['dollars on one line in a list', '1. One:\n   $$a=1$$\n2. **bold**', 2],
    ['dollars between blank lines in a list', '1. One:\n\n   $$a=1$$\n\n2. **bold**', 2],
    ['dollars on lines of their own in a list', '1. One:\n   $$\n   a=1\n   $$\n2. **bold**', 2],
    ['brackets in a quote', '> Note:\n> \\[\n> a=1\n> \\]\n> **bold**\n\nAfter', 0],
    ['brackets on one line in a quote', '> \\[ a=1 \\]\n\n**bold**', 0],
    ['brackets within a sentence', 'So \\[ a=1 \\] is **bold**', 0],
    ['brackets that open behind a sentence', 'We get \\[\na=1\n\\]\nso **bold**', 0],
    ['dollars that open behind a sentence', 'We get $$\na=1\n$$\nso **bold**', 0],
    ['words right behind the dollars', '$$\na=1\n$$ is **bold**', 0],
  ])('%s', (_, content, items) => {
    const c = html(content)
    expect(annotations(c)).toEqual(['a=1'])
    expect(c.querySelectorAll('.katex-display')).toHaveLength(1)
    expect(bold(c)).toEqual(['bold'])
    expect(c.querySelectorAll('li')).toHaveLength(items)
    expect(c.textContent).not.toContain('$$')
  })

  it.each([
    ['', ''],
    ['1. One:\n   ', '2. '],
  ])('takes a formula of several lines glued to its dollars (after %j)', (start, next) => {
    const pad = start && '   '
    const formula = ['\\begin{aligned}', 'a &= 1 \\\\', 'b &= 2', '\\end{aligned}']
    const c = html(`${start}$$${formula.join(`\n${pad}`)}$$\n\n${next}**bold**`)
    expect(annotations(c)).toEqual([formula.join('\n')])
    expect(c.querySelector('.katex-error')).toBeNull()
    expect(bold(c)).toEqual(['bold'])
  })

  it('keeps a formula of a table in its cell', () => {
    const c = html('| f | g |\n|---|---|\n| \\[ a=1 \\] | **bold** |\n\nAfter')
    expect(annotations(c)).toEqual(['a=1'])
    expect(c.querySelector('td .katex')).toBeTruthy()
    expect(bold(c)).toEqual(['bold'])
    expect(c.querySelectorAll('td')).toHaveLength(2)
  })

  it.each([
    ['Dear \\[Your Name\\], **bold**', 'Dear [Your Name], bold'],
    ['Yours,\n\n\\[Your Name\\]\n\n**bold**', '[Your Name]'],
    ['As shown \\[1\\], **bold**', 'As shown [1], bold'],
    ['- Prato ($$): good\n- Osteria ($$$): **bold**\n- Nonna ($$): fine', 'Osteria ($$$): bold'],
    ['- **bold** $$\n- Rating: 4\n- Price: $$', 'Price: $$'],
  ])('leaves prices and escaped brackets as the text they are (%#)', (content, shown) => {
    const c = html(content)
    expect(annotations(c)).toEqual([])
    expect(c.textContent?.replace(/\u200b/g, '')).toContain(shown)
    expect(bold(c)).toEqual(['bold'])
  })
})

describe('KaTeX assets are bundled', () => {
  const require = createRequire(import.meta.url)
  const cssPath = join(
    dirname(require.resolve('katex/package.json')),
    'dist',
    'katex.min.css'
  )

  it('imports the katex stylesheet from the package, not a URL', () => {
    const app = readFileSync(join(__dirname, '..', 'RenderMarkdown.tsx'), 'utf8')
    const css = readFileSync(join(__dirname, '..', '..', 'index.css'), 'utf8')
    expect(app).toContain("import 'katex/dist/katex.min.css'")
    expect(css).toContain('katex/dist/katex.min.css')
  })

  it('references only relative font files that exist, no CDN', () => {
    expect(existsSync(cssPath)).toBe(true)
    const css = readFileSync(cssPath, 'utf8')
    expect(css).not.toMatch(/https?:\/\//)
    const urls = Array.from(css.matchAll(/url\(([^)]+)\)/g)).map((m) =>
      m[1].replace(/["']/g, '')
    )
    expect(urls.length).toBeGreaterThan(0)
    for (const u of urls) {
      expect(u.startsWith('fonts/')).toBe(true)
      expect(existsSync(join(dirname(cssPath), u))).toBe(true)
    }
  })
})
