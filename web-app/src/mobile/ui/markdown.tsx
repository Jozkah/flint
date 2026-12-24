// A reply's markdown on the phone. The device token lives in this page's
// storage, so a reply must never become live markup: react-markdown builds
// React elements and shows raw HTML as text, only http(s) and mailto links are
// links, and pictures are linked rather than fetched.
import { memo, useDeferredValue, useEffect, useMemo, useState, type ComponentProps } from 'react'
import Markdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Processor } from 'unified'
import type { Element, ElementContent, Root as HastRoot } from 'hast'
import type { Break, PhrasingContent, Root } from 'mdast'
import { SKIP, visit } from 'unist-util-visit'
import { copyToClipboard } from '@/lib/clipboard'
import { normalizeLatex } from '@/lib/normalizeLatex'
import { rehypeBlockDir } from '@/lib/rehypeBlockDir'
import { rehypeStripFlankingZwsp } from '@/lib/rehypeStripFlankingZwsp'
import { decodeWebCiteHref, hostOf, isHttpUrl, linkifyWebCitations } from '@/lib/webUrl'
import { toast } from '../state/app'
import { t } from '../i18n'
import { I } from './icons'

// Safari 15.0-15.3, which the build targets, lacks this; react-markdown calls it
// for every reply.
const objects = Object as { hasOwn?: (o: object, key: PropertyKey) => boolean }
objects.hasOwn ??= (o, key) => Object.prototype.hasOwnProperty.call(o, key)

type Extension = { transforms?: unknown[] | null }

/**
 * GitHub's markdown without its e-mail pass over the finished tree: that pass
 * holds a regex lookbehind, which throws on Safari before 16.4. Links typed as
 * plain text still work, since the tokenizer finds those. Indented text is not
 * code either, as on the desktop: models indent prose far more often.
 */
export function remarkGfmPhone(this: Processor) {
  remarkGfm.call(this)
  const { fromMarkdownExtensions = [], micromarkExtensions } = this.data() as {
    fromMarkdownExtensions?: (Extension | Extension[])[]
    micromarkExtensions?: { disable: { null: string[] } }[]
  }
  micromarkExtensions?.push({ disable: { null: ['codeIndented'] } })
  for (const extension of fromMarkdownExtensions.flat()) delete extension.transforms
}

const MENTION = /(^|[^\w@/])(@[A-Za-z][\w.-]*)/g

/** One line of text, with its @mentions marked. */
function withMentions(line: string): PhrasingContent[] {
  const out: PhrasingContent[] = []
  let from = 0
  for (const m of line.matchAll(MENTION)) {
    const at = m.index + m[1].length
    if (at > from) out.push({ type: 'text', value: line.slice(from, at) })
    out.push({
      type: 'emphasis',
      data: { hName: 'span', hProperties: { className: ['ment'] } },
      children: [{ type: 'text', value: m[2] }],
    })
    from = at + m[2].length
  }
  if (from < line.length) out.push({ type: 'text', value: line.slice(from) })
  return out
}

/** Marks @mentions, and keeps typed line breaks (and `<br>`, which models use
 * inside table cells). */
function remarkChatText() {
  const br = (): Break => ({ type: 'break' })
  return (tree: Root) => {
    visit(tree, (node, index, parent) => {
      if (node.type === 'link' || node.type === 'linkReference') return SKIP
      if (!parent || index === undefined) return
      if (node.type === 'html' && /^<br\s*\/?>$/i.test(node.value)) {
        parent.children[index] = br()
        return
      }
      if (node.type !== 'text') return
      const nodes = node.value.split('\n').flatMap((line, i) => (i ? [br(), ...withMentions(line)] : withMentions(line)))
      parent.children.splice(index, 1, ...(nodes as typeof parent.children))
      return [SKIP, index + nodes.length]
    })
  }
}

const HOLDS_CARET = new Set(['p', 'li', 'ul', 'ol', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/** The caret at the end of the last line, as on the desktop; on a line of its
 * own after a code block or a table. */
function rehypeCaret() {
  const caret = (): Element => ({
    type: 'element',
    tagName: 'span',
    properties: { className: ['caret'], dataTestid: 'caret', ariaHidden: 'true' },
    children: [],
  })
  return (tree: HastRoot) => {
    let into: Element | null = null
    let children = tree.children as ElementContent[]
    for (;;) {
      const last = children.filter((c) => c.type !== 'text' || c.value.trim()).pop()
      if (last?.type !== 'element' || !HOLDS_CARET.has(last.tagName)) break
      into = last
      children = last.children
    }
    if (into) into.children.push(caret())
    else tree.children.push({ type: 'element', tagName: 'p', properties: {}, children: [caret()] })
  }
}

type Props<T extends keyof React.JSX.IntrinsicElements> = ComponentProps<T> & ExtraProps

function Link({ href = '', children }: Props<'a'>) {
  const cited = href.startsWith('#webcite-') ? decodeWebCiteHref(href) : null
  const url = cited ?? href
  // Anything else (a path, a `#` route, a pairing link) would move this app.
  if (!isHttpUrl(url) && !/^mailto:/i.test(url)) return <>{children}</>
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={cited ? 'cite' : undefined}>
      {cited ? hostOf(cited) : children}
    </a>
  )
}

const textOf = (node: ElementContent): string =>
  node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(textOf).join('') : ''

function CodeBlock({ node, children }: Props<'pre'>) {
  const code = node?.children[0]
  const names = code?.type === 'element' ? code.properties.className : undefined
  const language = Array.isArray(names) ? String(names[0] ?? '').replace(/^language-/, '') : ''
  const copy = async () => {
    const ok = await copyToClipboard(code ? textOf(code).replace(/\n$/, '') : '')
    toast(ok ? t('common.copied') : t('common.copyFailed'))
  }
  return (
    <div className="cblk">
      <div className="cbh">
        <span>{language}</span>
        <button type="button" className="ib" aria-label={t('common.copy')} onClick={() => void copy()}>
          <I n="copy" />
        </button>
      </div>
      <pre dir="ltr">{children}</pre>
    </div>
  )
}

const COMPONENTS: Components = {
  a: Link,
  img: ({ src, alt }: Props<'img'>) => <Link href={typeof src === 'string' ? src : ''}>{alt || src}</Link>,
  pre: CodeBlock,
  table: ({ children }: Props<'table'>) => (
    <div className="tblw">
      <table>{children}</table>
    </div>
  ),
}

const REMARK = [remarkGfmPhone, remarkChatText]
const REHYPE = [rehypeStripFlankingZwsp, rehypeBlockDir]
const REHYPE_WRITING = [...REHYPE, rehypeCaret]

type MathPlugins = typeof import('./math')
let mathPlugins: MathPlugins | null = null

/** The formula plugins, once a reply needs them. */
function useMath(needed: boolean): MathPlugins | null {
  const [loaded, setLoaded] = useState(mathPlugins)
  useEffect(() => {
    if (!needed || loaded) return
    let gone = false
    import('./math').then(
      (m) => {
        mathPlugins = m
        if (!gone) setLoaded(m)
      },
      () => undefined // Offline: the formula stays as typed.
    )
    return () => {
      gone = true
    }
  }, [needed, loaded])
  return needed ? loaded : null
}

/** Memoized: a conversation redraws on every piece of a streaming reply, and
 * the finished messages above it must not be parsed again each time. */
export const Prose = memo(function Prose({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const latest = useDeferredValue(text)
  // Formulas and prices are told apart over the whole text, so not until it is
  // all there.
  const source = useMemo(
    () => linkifyWebCitations(streaming ? latest : normalizeLatex(text)),
    [streaming, latest, text]
  )
  const math = useMath(!streaming && /(^|[^\\])\$/.test(source))
  return (
    <div className="prose">
      <Markdown
        remarkPlugins={math ? [...REMARK, math.remarkMath] : REMARK}
        rehypePlugins={streaming ? REHYPE_WRITING : math ? [...REHYPE, math.rehypeKatex] : REHYPE}
        components={COMPONENTS}
      >
        {source}
      </Markdown>
    </div>
  )
})
