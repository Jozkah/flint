import type { Ref } from 'react'
import { Hand, Maximize2, Minimize2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { FlintMark } from '@/components/shell/FlintMark'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

/** Who drives the browser. `none`: no agent has anything to do with it. */
export type BrowserControl = 'flint' | 'user' | 'none'

/**
 * Says who has control of the browser, passes it over, and shows the browser
 * large. The button that passes control stays the same element, so the focus
 * does not get lost on it.
 */
export function BrowserControlPill({
  control,
  waiting = false,
  live,
  enlarged,
  onTakeOver,
  onHandBack,
  onEnlarge,
  switchRef,
  enlargeRef,
}: {
  control: BrowserControl
  /** Flint would like to go on. */
  waiting?: boolean
  /** Whether something happens in the browser right now; left out where nobody knows. */
  live?: boolean
  enlarged: boolean
  onTakeOver: () => void
  onHandBack: () => void
  onEnlarge: (enlarged: boolean) => void
  switchRef?: Ref<HTMLButtonElement>
  enlargeRef?: Ref<HTMLButtonElement>
}) {
  const { t } = useTranslation()
  const user = control === 'user'
  const pace = live ? t('common:browserToolMirror.live') : t('common:browserToolMirror.idle')
  const size = enlarged ? t('browser-agent:window.shrink') : t('browser-agent:window.enlarge')
  return (
    <div
      role="group"
      aria-label={t('browser-agent:window.control')}
      data-testid="browser-pill"
      data-control={control}
      className="flex h-11 max-w-full shrink-0 items-center gap-1.5 rounded-full bg-popover p-1.5 text-popover-foreground shadow-pop"
    >
      {control !== 'none' && (
        <>
          <span className="relative grid size-7 shrink-0 place-items-center">
            {user ? (
              <Hand className="size-4 text-foreground" aria-hidden />
            ) : (
              <FlintMark className="size-5" />
            )}
            {live !== undefined && !user && (
              <span
                role="img"
                aria-label={pace}
                title={pace}
                data-testid="browser-live"
                data-live={live}
                className={cn(
                  'absolute right-0.5 bottom-0.5 size-2 rounded-full ring-2 ring-popover',
                  live ? 'bg-success motion-safe:animate-pulse' : 'bg-muted-foreground/60'
                )}
              />
            )}
          </span>
          {/* Announced when it changes, whoever changed it. */}
          <span role="status" className="flex min-w-0 flex-col pr-1.5">
            <span className="truncate text-sm leading-tight font-medium">
              {user ? t('browser-agent:window.youHave') : t('browser-agent:window.flintHas')}
            </span>
            {user && waiting && (
              <span data-testid="browser-waiting" className="truncate text-xs leading-tight text-muted-foreground">
                {t('browser-agent:window.waiting')}
              </span>
            )}
          </span>
          <Button
            ref={switchRef}
            data-testid="browser-control"
            className="h-8 rounded-full px-3.5 text-sm max-sm:rounded-full"
            onClick={user ? onHandBack : onTakeOver}
          >
            {user ? t('browser-agent:pane.handBack') : t('browser-agent:pane.takeOver')}
          </Button>
        </>
      )}
      <Button
        ref={enlargeRef}
        variant="ghost"
        data-testid="browser-enlarge"
        aria-label={size}
        title={size}
        className={cn('h-8 rounded-full max-sm:rounded-full', control === 'none' ? 'px-3 text-sm' : 'w-8 px-0')}
        onClick={() => onEnlarge(!enlarged)}
      >
        {enlarged ? <Minimize2 className="size-4" aria-hidden /> : <Maximize2 className="size-4" aria-hidden />}
        {control === 'none' && <span aria-hidden>{size}</span>}
      </Button>
    </div>
  )
}
