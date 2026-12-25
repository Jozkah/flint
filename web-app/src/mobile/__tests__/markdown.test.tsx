import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { unified, type Processor } from 'unified'
import { Prose, remarkGfmPhone } from '../ui/markdown'
import { resetApp } from './helpers'

const copy = vi.hoisted(() => vi.fn(async (_text: string) => true))
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: copy }))
const parses = vi.hoisted(() => ({ count: 0 }))
vi.mock('react-markdown', async (original) => {
  const { default: Markdown } = await original<typeof import('react-markdown')>()
  return {
    default: (props: Parameters<typeof Markdown>[0]) => {
      parses.count++
      return Markdown(props)
    },
  }
})

const show = (text: string, streaming = false) =>
  render(<Prose text={text} streaming={streaming} />).container.querySelector('.prose') as HTMLElement

beforeEach(() => {
  copy.mockClear()
  resetApp()
})

describe('a reply on the phone', () => {
  it('draws headings, emphasis, quotes and numbered lists instead of their symbols', () => {
    const el = show('## Which cache\n\nUse **Redis**, *not* the map.\n\n> Keep it short.\n\n3. Add\n   - pin it\n4. Swap')
    expect(el.querySelector('h2')).toHaveTextContent('Which cache')
    expect(el.querySelector('strong')).toHaveTextContent('Redis')
    expect(el.querySelector('em')).toHaveTextContent('not')
    expect(el.querySelector('blockquote')).toHaveTextContent('Keep it short.')
    expect(el.querySelector('ol')).toHaveAttribute('start', '3')
    expect(el.querySelector('ol ul li')).toHaveTextContent('pin it')
    expect(el.textContent).not.toMatch(/[#*>]/)
  })

  it('draws a table inside its own sideways scroller', () => {
    const el = show('| Option | Shared |\n| --- | --- |\n| Redis | yes<br>always |')
    const table = el.querySelector('table')!
    expect(table.parentElement).toHaveClass('tblw')
    expect(table.querySelectorAll('td')).toHaveLength(2)
    expect(table.querySelector('td br')).not.toBeNull()
  })

  it('keeps line breaks the model or a person typed', () => {
    expect(show('first\nsecond').querySelectorAll('p br')).toHaveLength(1)
  })

  it('keeps the lines of raw markup apart, and formats what follows it', () => {
    expect(show('<div>\n<p>a</p>\n</div>').querySelectorAll('br')).toHaveLength(2)
    expect(show('<br>\n**Bold** after').querySelector('strong')).toHaveTextContent('Bold')
  })

  it('does not mistake indented text for code, as on the desktop', () => {
    const el = show('Note:\n\n    four spaces in')
    expect(el.querySelector('pre')).toBeNull()
    expect(el).toHaveTextContent('four spaces in')
  })

  it('colours @mentions, but not inside code or an e-mail address', () => {
    const el = show('Ask @Flint about `@types` or mail me@example.com')
    expect([...el.querySelectorAll('.ment')].map((n) => n.textContent)).toEqual(['@Flint'])
  })
})

describe('links and pictures', () => {
  it('opens web links outside the app', () => {
    const el = show('[docs](https://redis.io/docs) and https://example.com/a')
    const links = [...el.querySelectorAll('a')]
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://redis.io/docs', 'https://example.com/a'])
    for (const a of links) {
      expect(a).toHaveAttribute('target', '_blank')
      expect(a.getAttribute('rel')).toMatch(/noopener/)
    }
  })

  it.each([
    ['a script', '[x](javascript:alert(1))'],
    ['a pairing link', '[x](#pair=abc)'],
    ['an app route', '[x](#/settings/remote)'],
    ['a path on the computer', '[x](internal/client.go)'],
    ['another origin without a scheme', '[x](//evil.example/m/)'],
    ['this app under its full address', `[x](${location.origin}/m/#pair=abc)`],
  ])('leaves %s as plain text', (_, text) => {
    const el = show(text)
    expect(el.querySelector('a')).toBeNull()
    expect(el).toHaveTextContent('x')
  })

  // `https:/m/` names the host m when read alone, but a path of this app when
  // a page on https resolves it.
  it('writes a web link out in full, so this page cannot resolve it to itself', () => {
    const el = show('[x](https:/m/#pair=abc) [x](#webcite-https%3A%2Fm%2F%23pair%3Dabc)')
    const links = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'))
    expect(links).toEqual(['https://m/#pair=abc', 'https://m/#pair=abc'])
  })

  it('keeps underscores and brackets in an address', () => {
    const url = 'https://en.wikipedia.org/wiki/Rust_(programming_language)'
    expect(show(`[Rust](${url})`).querySelector('a')).toHaveAttribute('href', url)
  })

  it('makes a linked picture one link, to where it leads', () => {
    const links = show('[![build](https://img.example/b.svg)](https://ci.example/run)').querySelectorAll('a')
    expect([...links].map((a) => a.getAttribute('href'))).toEqual(['https://ci.example/run'])
    expect(links[0]).toHaveTextContent('build')
  })

  it('never turns markup in a reply into elements', () => {
    const el = show('<img src=x onerror="alert(1)">\n\nhi <script>alert(1)</script> <iframe src="https://e.example"></iframe>')
    expect(el.querySelector('img,script,iframe')).toBeNull()
    expect(el).toHaveTextContent('onerror')
  })

  it('links a remote picture instead of fetching it', () => {
    const el = show('![chart](https://tracker.example/p.png)')
    expect(el.querySelector('img')).toBeNull()
    expect(el.querySelector('a')).toHaveAttribute('href', 'https://tracker.example/p.png')
    expect(el.querySelector('a')).toHaveTextContent('chart')
  })

  it('shows a citation marker as a link named after the site', () => {
    const el = show('Redis is fast [[cite:https://www.redis.io/docs]].')
    expect(el.querySelector('a.cite')).toHaveAttribute('href', 'https://www.redis.io/docs')
    expect(el.querySelector('a.cite')).toHaveTextContent('redis.io')
    expect(el.textContent).not.toContain('[[')
  })
})

describe('code', () => {
  it('names the language and copies exactly the code', async () => {
    show('```go\nfunc key(b string) string {\n\treturn b\n}\n```')
    expect(screen.getByText('go')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(copy).toHaveBeenCalledWith('func key(b string) string {\n\treturn b\n}'))
  })
})

describe('while a reply is being written', () => {
  it.each([
    ['a paragraph', 'Hello wor', 'p'],
    ['a list item', '- one\n- tw', 'li:last-child'],
    ['a heading', '## Which ca', 'h2'],
  ])('keeps the caret at the end of %s', (_, text, where) => {
    const el = show(text, true)
    expect(el.querySelectorAll('.caret')).toHaveLength(1)
    expect(el.querySelector(where)!.lastElementChild).toHaveClass('caret')
  })

  it('puts the caret under an unfinished code block, and shows one before any text', () => {
    expect(show('```go\nfunc', true).lastElementChild!.querySelector('.caret')).not.toBeNull()
    expect(show('', true).querySelectorAll('.caret')).toHaveLength(1)
  })

  it('reads each new piece once', () => {
    const { rerender } = render(<Prose text="one" streaming />)
    parses.count = 0
    rerender(<Prose text="one two" streaming />)
    expect(parses.count).toBe(1)
  })

  it('has no caret once finished', () => {
    expect(show('done').querySelector('.caret')).toBeNull()
  })
})

describe('math', () => {
  it('draws formulas in either notation', async () => {
    const el = show('Cost is $O(n \\log n)$ or \\(x^2\\).')
    await waitFor(() => expect(el.querySelectorAll('.katex')).toHaveLength(2))
  })

  it('keeps a formula from covering the screen', async () => {
    const el = show('$\\rule{500em}{500em}$')
    await waitFor(() => expect(el.querySelector('.katex-html')).not.toBeNull())
    expect(el.querySelector('.katex-html')!.innerHTML).not.toContain('500em')
  })

  it('leaves prices alone', async () => {
    const el = show('It costs $5 now and $10 later.')
    expect(el).toHaveTextContent('It costs $5 now and $10 later.')
    expect(el.querySelector('.katex')).toBeNull()
  })
})

describe('a reply that cannot be drawn', () => {
  const deep = '>'.repeat(5000) + ' deep'

  it('is shown as typed instead of taking the app down', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const el = show(deep)
    expect(el).toHaveTextContent('deep')
    quiet.mockRestore()
  })

  it('is drawn again once its text can be', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender, container } = render(<Prose text={deep} streaming />)
    rerender(<Prose text="**fine**" streaming />)
    expect(container.querySelector('strong')).toHaveTextContent('fine')
    quiet.mockRestore()
  })
})

describe('older iPhones', () => {
  // mdast-util-gfm-autolink-literal's transform holds a regex lookbehind,
  // which throws on Safari before 16.4. It must never run on the phone.
  it('drops the e-mail transform that needs a newer Safari', () => {
    const data = (unified().use(remarkGfmPhone).freeze() as Processor).data() as {
      fromMarkdownExtensions?: unknown[]
    }
    const extensions = (data.fromMarkdownExtensions ?? []).flat(3) as { transforms?: unknown[] }[]
    expect(extensions.length).toBeGreaterThan(1)
    expect(extensions.flatMap((e) => e.transforms ?? [])).toEqual([])
  })

  // The build targets Safari 15; Object.hasOwn came with 15.4, and the
  // markdown library calls it for every reply.
  it('draws a reply where Object.hasOwn is missing', async () => {
    const native = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!
    Reflect.deleteProperty(Object, 'hasOwn')
    try {
      vi.resetModules()
      const fresh = await import('../ui/markdown')
      const { container } = render(<fresh.Prose text="**bold**" />)
      expect(container.querySelector('strong')).toHaveTextContent('bold')
    } finally {
      Object.defineProperty(Object, 'hasOwn', native)
    }
  })
})
