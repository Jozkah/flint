
import { Components, ExtraProps } from 'react-markdown'
import { memo, useDeferredValue, useMemo, useRef } from 'react'
import {
  cn,
  disableIndentedCodeBlockPlugin,
  splitHtmlArtifacts,
} from '@/lib/utils'
import { useInterfaceSettings } from '@/hooks/useInterfaceSettings'
import { HtmlArtifact } from '@/components/HtmlArtifact'
import { findNamedBlock } from '@/lib/codeBlockFilename'
// import 'katex/dist/katex.min.css'
import {
  defaultRehypePlugins,
  Streamdown,
  type MermaidErrorComponentProps,
} from 'streamdown'
import { cjk } from '@streamdown/cjk'
import { code } from '@streamdown/code'
import { guardCodePlugin } from '@/lib/guardedCodePlugin'
import { CodeWrapToggles } from '@/components/CodeWrapToggles'
import { mermaid } from '@streamdown/mermaid'

import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import { MermaidError } from '@/components/MermaidError'
import { CitationLink } from '@/components/CitationLink'
import { WebCitationChip } from '@/components/WebCitationChip'
import { CoworkFileRef } from '@/containers/message/CoworkFileRef'
import { InlinePathLink } from '@/containers/message/InlinePathLink'
import { PATH_HREF_PREFIX } from '@/lib/pathOpen'
import { remarkFileRefs, FILE_REF_HREF_PREFIX } from '@/lib/coworkFileRefs'
import { MarkdownTable } from '@/components/MarkdownTable'
import { MarkdownImage } from '@/components/MarkdownImage'
import { rehypeSafeInlineHtml } from '@/lib/rehypeSafeInlineHtml'
import { rehypeStripFlankingZwsp } from '@/lib/rehypeStripFlankingZwsp'
import { rehypeBlockDir } from '@/lib/rehypeBlockDir'
import { remarkLineBreaks } from '@/lib/remarkLineBreaks'
import { decodeWebCiteHref, linkifyWebCitations } from '@/lib/webUrl'
import { normalizeLatex } from '@/lib/normalizeLatex'
import { mermaidConfigFor } from '@/lib/mermaidTheme'
import { useTheme } from '@/hooks/useTheme'

interface MarkdownProps {
  content: string
  className?: string
  components?: Components
  isUser?: boolean
  isStreaming?: boolean
  messageId?: string
  isAnimating?: boolean
}

// Hoisted so their identity is stable across renders — Streamdown is memoized
// with a shallow prop compare, and fresh literals here would defeat it, forcing
// a full re-parse + re-highlight on every streamed token.
const REMARK_PLUGINS = [
  remarkGfm,
  remarkMath,
  disableIndentedCodeBlockPlugin,
  // Turn explicit `@path` references into fragment links; inert (rendered as
  // plain text) wherever no code-panel opener is provided, e.g. the chat route.
  remarkFileRefs,
]
const REMARK_PLUGINS_USER = [...REMARK_PLUGINS, remarkLineBreaks]
// A link that may not be followed is shown as the text it is. By itself the
// plugin puts "[blocked]" behind it, which reads as if something had failed.
const [harden, hardenOptions] = defaultRehypePlugins.harden as [never, object]
const HARDEN = [
  harden,
  { ...hardenOptions, linkBlockPolicy: 'text-only' },
] as typeof defaultRehypePlugins.harden
const REHYPE_PLUGINS_USER = [
  rehypeStripFlankingZwsp,
  rehypeKatex,
  HARDEN,
  rehypeBlockDir,
]
// Model output may carry inline HTML (e.g. <span style="color:...">); it is
// parsed, then cut down to an allowlist before KaTeX/harden run. User text stays
// literal so pasted markup is never reinterpreted.
const REHYPE_PLUGINS_MODEL = [
  defaultRehypePlugins.raw,
  rehypeSafeInlineHtml,
  rehypeStripFlankingZwsp,
  rehypeKatex,
  HARDEN,
  rehypeBlockDir,
]
const STREAMDOWN_PLUGINS = { code: guardCodePlugin(code), mermaid, cjk }
const STREAMDOWN_CONTROLS = { mermaid: { fullscreen: false } }
const LINK_SAFETY = { enabled: false }

// While streaming, the active (unclosed) code block would be re-highlighted by
// Shiki over its whole contents on every commit — O(n) per render, and the
// highlighted DOM is re-inserted wholesale (slow on webkitgtk). Render plain
// text instead; Streamdown's Shiki CodeBlock takes over once streaming ends.
type CodeProps = React.HTMLAttributes<HTMLElement> & ExtraProps
function StreamingCode({ node, className, children, ...props }: CodeProps) {
  const pos = node?.position
  const isInline = !pos || pos.start.line === pos.end.line
  if (isInline) {
    return (
      <code
        className={cn(
          'rounded-[5px] bg-accent px-1.5 py-0.5 font-mono text-[0.86em]',
          className
        )}
        {...props}
      >
        {children}
      </code>
    )
  }
  return (
    // The card carries the padding and the inner <pre> scrolls, so a long line
    // scrolled sideways is clipped inside the padding instead of running
    // flush against the card's border.
    <div className="mt-1 mb-3 rounded-[10px] border-[0.8px] border-border bg-code-bg px-3 py-2.5">
      <pre className="overflow-x-auto">
        <code className={cn('font-mono text-xs leading-[1.6]', className)}>{children}</code>
      </pre>
    </div>
  )
}
const STREAMING_COMPONENTS: Components = { code: StreamingCode }

const CODE_BLOCK_SELECTOR = '[data-streamdown="code-block"]'
const CODE_BODY_SELECTOR = '[data-streamdown="code-block-body"]'
const DOWNLOAD_BUTTON_SELECTOR = '[data-streamdown="code-block-download-button"]'

// Streamdown saves every code block as `file.<ext>` and has no filename hook.
// For a block whose fence or first-line comment names its file, take the click
// before Streamdown's own handler and save the code under that name instead;
// any other block keeps Streamdown's behavior.
function saveNamedCodeBlock(
  event: React.MouseEvent<HTMLElement>,
  markdown: string
) {
  const target = event.target
  if (!(target instanceof Element)) return
  const button = target.closest(DOWNLOAD_BUTTON_SELECTOR)
  if (!button) return
  const body = button
    .closest(CODE_BLOCK_SELECTOR)
    ?.querySelector(CODE_BODY_SELECTOR)
  const named = body ? findNamedBlock(markdown, body.textContent ?? '') : null
  if (!named) return

  event.preventDefault()
  event.stopPropagation()
  const url = URL.createObjectURL(
    new Blob([named.code], { type: 'text/plain' })
  )
  const link = document.createElement('a')
  link.href = url
  link.download = named.fileName
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function RenderMarkdownComponent({
  content,
  className,
  isUser,
  components,
  messageId,
  isAnimating,
  isStreaming,
}: MarkdownProps) {
  const renderHtmlArtifacts = useInterfaceSettings(
    (s) => s.renderHtmlArtifacts
  )
  const showInlineCitations = useInterfaceSettings((s) => s.showInlineCitations)
  const wrapCodeLines = useInterfaceSettings((s) => s.wrapCodeLines)
  const rootRef = useRef<HTMLDivElement>(null)

  // Coalesce rapid streamed updates: React renders the deferred (older) value
  // while new tokens arrive and skips intermediates under load, so the memoized
  // Streamdown subtree re-renders far less than once per token. Always converges
  // to the latest value, so it can't get stuck. Non-streaming uses content as-is.
  const deferredContent = useDeferredValue(content)
  const effectiveContent = isStreaming ? deferredContent : content

  // normalizeLatex is O(n) over the full string and its cache misses every chunk;
  // skip it while streaming (LaTeX can't render mid-token) to avoid O(n²) cost.
  const normalizedContent = useMemo(
    () =>
      linkifyWebCitations(
        isStreaming ? effectiveContent : normalizeLatex(effectiveContent),
        showInlineCitations
      ),
    [effectiveContent, isStreaming, showInlineCitations]
  )

  const mergedComponents = useMemo<Components>(() => {
    const Anchor = (
      props: React.AnchorHTMLAttributes<HTMLAnchorElement>
    ) => {
      const { href, children, className: aClass } = props
      if (typeof href === 'string' && href.startsWith(FILE_REF_HREF_PREFIX)) {
        return (
          <CoworkFileRef href={href} className={aClass}>
            {children}
          </CoworkFileRef>
        )
      }
      if (typeof href === 'string' && href.startsWith(PATH_HREF_PREFIX)) {
        return (
          <InlinePathLink href={href} className={aClass}>
            {children}
          </InlinePathLink>
        )
      }
      if (typeof href === 'string' && href.startsWith('#cite-')) {
        return (
          <CitationLink href={href} className={aClass}>
            {children}
          </CitationLink>
        )
      }
      if (typeof href === 'string' && href.startsWith('#webcite-')) {
        const url = decodeWebCiteHref(href)
        if (!url) return <>{children}</>
        return <WebCitationChip messageId={messageId} url={url} />
      }
      // A web link opens outside the app, never replacing the chat.
      if (typeof href === 'string' && /^https?:\/\//i.test(href)) {
        return (
          <a {...props} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        )
      }
      // mailto opens the mail client; an in-page #fragment (footnotes) cannot
      // leave the document. Every other scheme (javascript:, data:, file:,
      // jan://, relative or protocol-relative paths) renders as plain text.
      if (
        typeof href === 'string' &&
        (/^mailto:/i.test(href) || /^#[^/\\]*$/.test(href))
      ) {
        return <a {...props}>{children}</a>
      }
      return <>{children}</>
    }
    return {
      a: Anchor,
      table: MarkdownTable,
      img: MarkdownImage,
      ...(components ?? {}),
    } as Components
  }, [components, messageId])

  // Interactive HTML artifacts: only when the user opted in and the stream is
  // complete (an incomplete fence must not be torn out mid-token). Splitting the
  // string keeps Streamdown's code/mermaid/inline handling intact for everything
  // else — overriding its `code` component would replace all of it.
  const segments = useMemo(() => {
    if (isStreaming || !renderHtmlArtifacts) return null
    const segs = splitHtmlArtifacts(normalizedContent)
    return segs.some((s) => s.type === 'html' || s.type === 'svg')
      ? segs
      : null
  }, [normalizedContent, isStreaming, renderHtmlArtifacts])

  return (
    <div
      dir="auto"
      className={cn(
        'markdown wrap-break-word select-text',
        isUser && 'is-user',
        className
      )}
      ref={rootRef}
      data-code-wrap={wrapCodeLines ? 'on' : undefined}
      onClickCapture={(event) => saveNamedCodeBlock(event, normalizedContent)}
    >
      <CodeWrapToggles
        root={rootRef}
        active={!isStreaming}
        blockKey={messageId}
      />
      {segments
        ? segments.map((seg, i) =>
            seg.type === 'html' ? (
              <HtmlArtifact key={i} code={seg.content} />
            ) : seg.type === 'svg' ? (
              <HtmlArtifact
                key={i}
                code={seg.content}
                allowScripts={false}
                language="xml"
              />
            ) : (
              <StreamdownView
                key={i}
                content={seg.content}
                isStreaming={isStreaming}
                isAnimating={isAnimating}
                messageId={messageId}
                className={className}
                components={mergedComponents}
                isUser={isUser}
              />
            )
          )
        : (
          <StreamdownView
            content={normalizedContent}
            isStreaming={isStreaming}
            isAnimating={isAnimating}
            messageId={messageId}
            className={className}
            components={mergedComponents}
            isUser={isUser}
          />
        )}
    </div>
  )
}

interface StreamdownViewProps {
  content: string
  components: Components
  className?: string
  isStreaming?: boolean
  isAnimating?: boolean
  messageId?: string
  isUser?: boolean
}

function StreamdownViewComponent({
  content,
  components,
  className,
  isStreaming,
  isAnimating,
  messageId,
  isUser,
}: StreamdownViewProps) {
  const isDark = useTheme((s) => s.isDark)
  const isWarm = useTheme((s) => s.darkPalette === 'warm')
  const mermaidOptions = useMemo(
    () => ({
      config: mermaidConfigFor(isDark, isWarm),
      ...(messageId
        ? {
            errorComponent: (props: MermaidErrorComponentProps) => (
              <MermaidError messageId={messageId} {...props} />
            ),
          }
        : {}),
    }),
    [messageId, isDark, isWarm]
  )

  const mergedClassName = useMemo(
    () =>
      cn('size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0', className),
    [className]
  )

  // The word fade-in is for text that appears all at once (a reply that was
  // not streamed). A reply already shown token by token must not be faded in
  // again when its stream ends: the finished text went blank and came back
  // over ~2 s, while the tokens/sec footer below it was already showing.
  const wasStreamedRef = useRef(false)
  if (isStreaming) wasStreamedRef.current = true
  const animate =
    isStreaming || wasStreamedRef.current ? false : (isAnimating ?? true)

  // Skip Shiki on the in-progress code block while streaming.
  const effectiveComponents = useMemo(
    () =>
      isStreaming ? { ...components, ...STREAMING_COMPONENTS } : components,
    [components, isStreaming]
  )

  return (
    <Streamdown
      // A diagram already drawn keeps the colours it was drawn with: toggling
      // light/dark left dark boxes with pale arrows on a light card until the
      // app was reloaded. A new key draws them again with the new theme.
      key={!isDark ? 'light' : isWarm ? 'dark-warm' : 'dark'}
      mode={isStreaming ? 'streaming' : 'static'}
      parseIncompleteMarkdown={isStreaming ?? false}
      animate={animate}
      animationDuration={500}
      linkSafety={LINK_SAFETY}
      className={mergedClassName}
      remarkPlugins={isUser ? REMARK_PLUGINS_USER : REMARK_PLUGINS}
      rehypePlugins={isUser ? REHYPE_PLUGINS_USER : REHYPE_PLUGINS_MODEL}
      components={effectiveComponents}
      plugins={STREAMDOWN_PLUGINS}
      controls={STREAMDOWN_CONTROLS}
      mermaid={mermaidOptions}
    >
      {content}
    </Streamdown>
  )
}

const StreamdownView = memo(StreamdownViewComponent)
export const RenderMarkdown = memo(
  RenderMarkdownComponent,
  (prevProps, nextProps) =>
    prevProps.content === nextProps.content &&
    prevProps.isStreaming === nextProps.isStreaming
)
