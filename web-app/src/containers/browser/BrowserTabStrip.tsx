import { useEffect, useRef, type HTMLAttributes, type ReactNode } from 'react'
import { Globe, LoaderCircle, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { FadeText } from '@/components/ui/fade-text'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

export type BrowserTab = {
  id: string
  /** Empty for a blank tab, or a page that has not said its name. */
  title: string
  loading?: boolean
}

/**
 * The tabs of a browser window. Arrow keys, Home and End go from one to the
 * next, Delete closes the one in focus, as the tab pattern has it.
 *
 * `locked`: Flint has control. The tabs can still be read, and say why they do
 * not answer.
 */
export function BrowserTabStrip({
  tabs,
  activeId,
  panelId,
  locked = false,
  canAdd = true,
  onSelect,
  onClose,
  onNew,
  tools,
  bar,
}: {
  tabs: BrowserTab[]
  activeId: string | null
  /** The page area the tabs switch. */
  panelId: string
  locked?: boolean
  /** False when there are as many tabs as there may be. */
  canAdd?: boolean
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
  /** What belongs to the window as a whole, at its right end. */
  tools?: ReactNode
  /** For a window that is moved by its strip. */
  bar?: HTMLAttributes<HTMLDivElement>
}) {
  const { t } = useTranslation()
  const list = useRef<HTMLDivElement>(null)
  const why = locked ? t('browser-agent:window.takeOverFirst') : undefined

  // The keyboard stays with the tabs when the one it was on is closed.
  const closing = useRef<string | null>(null)
  useEffect(() => {
    if (!closing.current || tabs.some((tab) => tab.id === closing.current)) return
    closing.current = null
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
  }, [tabs])

  // The tab in front may have been brought there by somebody else.
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  const goTo = (index: number) => {
    const tab = tabs[(index + tabs.length) % tabs.length]
    if (!tab) return
    list.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(tab.id)}"]`)?.focus()
    if (!locked) onSelect(tab.id)
  }
  const onKeyDown = (e: React.KeyboardEvent, index: number) => {
    if (e.key === 'ArrowRight') goTo(index + 1)
    else if (e.key === 'ArrowLeft') goTo(index - 1)
    else if (e.key === 'Home') goTo(0)
    else if (e.key === 'End') goTo(tabs.length - 1)
    else if (e.key === 'Delete' && !locked) {
      closing.current = tabs[index].id
      onClose(tabs[index].id)
    } else return
    e.preventDefault()
  }

  return (
    <div
      {...bar}
      data-testid="browser-tabs"
      className={cn('flex h-10 shrink-0 items-end gap-1 bg-(--bw-strip) pr-1.5 pl-3', bar?.className)}
    >
      <div
        ref={list}
        role="tablist"
        aria-label={t('browser-agent:window.tabs')}
        title={why}
        className="flex min-w-0 items-end overflow-x-auto overflow-y-hidden pt-1.5 pl-2 -ml-2 [scrollbar-width:none]"
      >
        {tabs.map((tab, index) => {
          const active = tab.id === activeId
          const title = tab.title || t('browser-agent:window.newTab')
          return (
            <div
              key={tab.id}
              role="presentation"
              data-active={active || undefined}
              // A line between two tabs, unless one of them is in front.
              className={cn(
                'relative flex h-[34px] w-48 min-w-[5.5rem] shrink items-center rounded-t-[10px] text-xs [container:tab/inline-size]',
                'after:absolute after:inset-y-2.5 after:right-0 after:w-px after:bg-border-strong last:after:hidden data-active:after:hidden has-[+[data-active]]:after:hidden',
                active
                  ? 'z-10 bg-(--bw-bar) text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {active && (
                <>
                  <span aria-hidden className="absolute bottom-0 -left-2 size-2 bg-[radial-gradient(circle_at_0_0,transparent_7.5px,var(--bw-bar)_8px)]" />
                  <span aria-hidden className="absolute bottom-0 -right-2 size-2 bg-[radial-gradient(circle_at_100%_0,transparent_7.5px,var(--bw-bar)_8px)]" />
                </>
              )}
              <button
                type="button"
                role="tab"
                id={`${panelId}-${tab.id}`}
                data-tab={tab.id}
                aria-selected={active}
                aria-controls={panelId}
                aria-disabled={locked || undefined}
                aria-keyshortcuts={locked ? undefined : 'Delete'}
                tabIndex={active ? 0 : -1}
                title={why ?? title}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => !locked && onSelect(tab.id)}
                onAuxClick={(e) => {
                  if (e.button === 1 && !locked) onClose(tab.id)
                }}
                onKeyDown={(e) => onKeyDown(e, index)}
                className={cn(
                  'flex h-full min-w-0 flex-1 cursor-default items-center gap-2 rounded-t-[10px] pr-7 pl-3 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  !active && '@max-[7rem]/tab:pr-2'
                )}
              >
                {tab.loading ? (
                  <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden />
                ) : (
                  <Globe className="size-3.5 shrink-0 opacity-80" aria-hidden data-testid="page-tab-icon" />
                )}
                <FadeText className="flex-1">{title}</FadeText>
              </button>
              <button
                type="button"
                // Delete does the same from the tab itself.
                tabIndex={-1}
                aria-label={t('browser-agent:window.closeTab', { title })}
                title={why ?? t('browser-agent:window.closeTab', { title })}
                aria-disabled={locked || undefined}
                data-testid="browser-tab-close"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => !locked && onClose(tab.id)}
                className={cn(
                  // A narrow tab has room for its name or for this. It is there
                  // again once the tab is in front.
                  !active && '@max-[7rem]/tab:hidden',
                  'absolute right-1.5 grid size-5 place-items-center rounded-full transition-colors duration-150 before:absolute before:-inset-y-2 before:-right-1.5 before:-left-0.5',
                  locked ? 'cursor-default opacity-40' : 'hover:bg-foreground/10 hover:text-foreground'
                )}
              >
                <X className="size-3" aria-hidden />
              </button>
            </div>
          )
        })}
      </div>
      {canAdd && (
        <Button
          variant="ghost"
          size="icon-sm"
          data-testid="browser-new-tab"
          aria-label={t('browser-agent:window.newTab')}
          title={why ?? t('browser-agent:window.newTab')}
          disabled={locked}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onNew}
          className="mb-[3px] rounded-full"
        >
          <Plus className="size-4" aria-hidden />
        </Button>
      )}
      <div className="min-w-2 flex-1" />
      {tools ? (
        <div className="mb-[5px] flex shrink-0 items-center gap-0.5" onPointerDown={(e) => e.stopPropagation()}>
          {tools}
        </div>
      ) : null}
    </div>
  )
}
