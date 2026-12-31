import { useEffect, useId, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useBrowserToolMirror } from '@/hooks/useBrowserToolMirror'
import {
  actInAgentBrowser,
  type BrowserAction,
  type BrowserPrompt,
  type BrowserRefusal,
} from '@/lib/browserTakeover'
import { cn } from '@/lib/utils'

/**
 * What the page in the agent's browser wants from the user who has control: an
 * answer to its dialog, or a choice from a dropdown list. The words are the
 * page's and are shown as text, under a line that says so.
 */
export function AgentPagePrompt({
  sessionId,
  run,
  onAnswered,
  onRefused,
}: {
  sessionId: string
  run: string
  /** The page goes on where it stopped, so the keyboard belongs to it again. */
  onAnswered: () => void
  onRefused: (why: BrowserRefusal) => void
}) {
  const prompt = useBrowserToolMirror((s) => s.byId[sessionId]?.window?.prompt ?? null)
  const act = (action: BrowserAction) => {
    onAnswered()
    actInAgentBrowser(run, action).catch(onRefused)
  }
  // One can follow another at once: each begins afresh.
  if (prompt?.kind === 'dialog') return <PageDialog key={prompt.seq} prompt={prompt} act={act} />
  if (prompt?.kind === 'list') return <PageList key={`${prompt.x} ${prompt.y}`} prompt={prompt} act={act} />
  return null
}

function PageDialog({
  prompt,
  act,
}: {
  prompt: Extract<BrowserPrompt, { kind: 'dialog' }>
  act: (action: BrowserAction) => void
}) {
  const { t } = useTranslation()
  const [text, setText] = useState(prompt.text)
  const titleId = useId()
  const messageId = useId()
  const first = useRef<HTMLElement | null>(null)
  useEffect(() => first.current?.focus(), [])
  const asks = prompt.dialog === 'prompt'
  const answer = (accept: boolean) =>
    act({ type: 'answer', accept, ...(accept && asks ? { text } : {}) })
  return (
    <div className="absolute inset-0 flex justify-center bg-scrim/50 p-4">
      <form
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        data-testid="agent-page-dialog"
        className="h-fit w-full max-w-sm rounded-xl bg-popover p-4 text-popover-foreground shadow-pop motion-safe:animate-dlg-in"
        onSubmit={(e) => {
          e.preventDefault()
          answer(true)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return
          e.preventDefault()
          answer(prompt.dialog === 'alert')
        }}
      >
        <p id={titleId} className="text-xs text-muted-foreground">
          {t('browser-agent:window.pageSays')}
        </p>
        <p id={messageId} className="mt-1 max-h-40 overflow-y-auto text-sm break-words whitespace-pre-wrap">
          {prompt.message}
        </p>
        {asks && (
          <Input
            ref={(el) => {
              first.current = el
            }}
            aria-label={t('browser-agent:window.answer')}
            value={text}
            onChange={(e) => setText(e.target.value)}
            className="mt-3"
          />
        )}
        <div className="mt-4 flex justify-end gap-2">
          {prompt.dialog !== 'alert' && (
            <Button type="button" variant="outline" onClick={() => answer(false)}>
              {t('common:cancel')}
            </Button>
          )}
          <Button
            type="submit"
            ref={(el: HTMLButtonElement | null) => {
              if (!asks) first.current = el
            }}
          >
            {t('browser-agent:window.ok')}
          </Button>
        </div>
      </form>
    </div>
  )
}

function PageList({
  prompt,
  act,
}: {
  prompt: Extract<BrowserPrompt, { kind: 'list' }>
  act: (action: BrowserAction) => void
}) {
  const { t } = useTranslation()
  const { options } = prompt
  const [index, setIndex] = useState(() => Math.max(0, options.findIndex((o) => o.selected)))
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  useEffect(() => list.current?.focus(), [])
  useEffect(() => {
    list.current?.children[0]?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [index])
  const go = (from: number, by: number) => {
    for (let i = from; i >= 0 && i < options.length; i += by) {
      if (!options[i].disabled) {
        setIndex(i)
        return
      }
    }
  }
  // Above the field when it lies in the lower half of the page.
  const above = prompt.y + prompt.height > 0.6
  return (
    <div
      className="absolute inset-0"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) act({ type: 'pick' })
      }}
    >
      <div
        ref={list}
        role="listbox"
        tabIndex={0}
        aria-label={t('browser-agent:window.choose')}
        aria-activedescendant={`${listId}-${index}`}
        data-testid="agent-page-list"
        style={{
          left: `${Math.min(prompt.x, 0.7) * 100}%`,
          minWidth: `${prompt.width * 100}%`,
          ...(above
            ? { bottom: `${(1 - prompt.y) * 100}%`, maxHeight: `${prompt.y * 100}%` }
            : { top: `${(prompt.y + prompt.height) * 100}%`, maxHeight: `${(1 - prompt.y - prompt.height) * 100}%` }),
        }}
        className="absolute max-w-[calc(100%-8px)] overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-pop outline-hidden motion-safe:animate-dd-in"
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') go(index + 1, 1)
          else if (e.key === 'ArrowUp') go(index - 1, -1)
          else if (e.key === 'Home') go(0, 1)
          else if (e.key === 'End') go(options.length - 1, -1)
          else if (e.key === 'Enter' || e.key === ' ') act({ type: 'pick', index })
          else if (e.key === 'Escape' || e.key === 'Tab') act({ type: 'pick' })
          else if (e.key.length === 1) {
            const letter = e.key.toLowerCase()
            const next = options.findIndex(
              (o, i) => i > index && !o.disabled && o.label.toLowerCase().startsWith(letter)
            )
            const any = options.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(letter))
            if (next >= 0 || any >= 0) setIndex(next >= 0 ? next : any)
          } else return
          e.preventDefault()
          e.stopPropagation()
        }}
      >
        <div role="presentation">
          {options.map((o, i) => (
            <div key={i} role="presentation">
              {o.group && o.group !== options[i - 1]?.group && (
                <p className="px-2 pt-1.5 pb-0.5 text-xs font-medium text-muted-foreground">{o.group}</p>
              )}
              <div
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === index}
                aria-disabled={o.disabled || undefined}
                onPointerEnter={() => !o.disabled && setIndex(i)}
                onClick={() => !o.disabled && act({ type: 'pick', index: i })}
                className={cn(
                  'flex min-h-7 items-center gap-2 rounded-md px-2 py-1 text-sm',
                  o.disabled ? 'text-muted-foreground opacity-60' : 'cursor-default',
                  i === index && !o.disabled && 'bg-foreground/10'
                )}
              >
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                {o.selected && <Check className="size-3.5 shrink-0" aria-hidden />}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
