import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from 'react'
import { Info } from 'lucide-react'
import { BrowserControlPill, type BrowserControl } from './BrowserControlPill'
import { BrowserStartPage } from './BrowserStartPage'
import { BrowserTabStrip, type BrowserTab } from './BrowserTabStrip'
import { BrowserToolbar } from './BrowserToolbar'
import { CornerNote } from './CornerNote'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

export type BrowserFrameHandle = {
  focusAddress: () => void
  /** A new tab, ready for an address. */
  newTab: () => void
  /** Out of the page, to where control is passed over. */
  focusPill: () => void
}

/**
 * A browser window: tabs, a toolbar with the address, the page, and below it
 * the pill that says who has control. The same window for the pane the user and
 * Flint share and for the browser Flint has to itself; what differs is only the
 * page put into it (`children`).
 *
 * While Flint has control the window's own controls wait; the user takes over
 * first. On a blank tab the start page is shown instead of the page.
 */
export function BrowserFrame({
  label,
  tabs,
  activeId,
  canAdd,
  address,
  canBack,
  canForward,
  loading,
  control,
  waiting,
  live,
  enlarged,
  aspect,
  notice,
  status,
  tools,
  windowTools,
  bar,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onBack,
  onForward,
  onReload,
  onGo,
  onTakeOver,
  onHandBack,
  onEnlarge,
  handle,
  className,
  children,
}: {
  /** Names the window for a screen reader. */
  label: string
  tabs: BrowserTab[]
  activeId: string | null
  canAdd?: boolean
  address: string
  canBack: boolean
  canForward: boolean
  loading?: boolean
  control: BrowserControl
  waiting?: boolean
  live?: boolean
  enlarged: boolean
  /** Width over height of a page that comes as a picture; without it the page fills the window. */
  aspect?: number
  /** One line under the toolbar: why something was not done. */
  notice?: ReactNode
  /** What Flint is doing, in the corner of the page. */
  status?: string
  tools?: ReactNode
  windowTools?: ReactNode
  bar?: HTMLAttributes<HTMLDivElement>
  onSelectTab: (id: string) => void
  onCloseTab: (id: string) => void
  onNewTab: () => void
  onBack: () => void
  onForward: () => void
  onReload: () => void
  onGo: (url: string) => void
  onTakeOver: () => void
  onHandBack: () => void
  onEnlarge: (enlarged: boolean) => void
  handle?: Ref<BrowserFrameHandle>
  className?: string
  children: ReactNode
}) {
  const { t } = useTranslation()
  const panelId = useId()
  const addressField = useRef<HTMLInputElement>(null)
  const passButton = useRef<HTMLButtonElement>(null)
  const sizeButton = useRef<HTMLButtonElement>(null)
  const locked = control === 'flint'
  const blank = !address
  // Said about the tab in front while the user types there; over with either.
  const [notAnAddress, setNotAnAddress] = useState(false)
  const [front, setFront] = useState(activeId)
  if (front !== activeId || (locked && notAnAddress)) {
    setFront(activeId)
    setNotAnAddress(false)
  }

  // A tab the user just opened is there to be sent somewhere.
  const asked = useRef(false)
  const newTab = () => {
    asked.current = true
    onNewTab()
  }
  useImperativeHandle(handle, () => ({
    focusAddress: () => addressField.current?.focus(),
    newTab,
    focusPill: () => (passButton.current ?? sizeButton.current)?.focus(),
  }))
  useEffect(() => {
    if (!asked.current || !blank) return
    asked.current = false
    addressField.current?.focus()
  }, [activeId, blank])

  const line = notAnAddress ? t('browser-agent:window.notAddress') : notice
  return (
    <div
      data-testid="browser-frame"
      className={cn(
        'flex min-h-0 min-w-0 flex-col items-center justify-center gap-3 [container-type:size]',
        '[--bw-bar:var(--card)] [--bw-field:var(--accent)] [--bw-strip:var(--acc-soft)] dark:[--bw-bar:var(--popover)] dark:[--bw-field:var(--background)] dark:[--bw-strip:var(--background)]',
        className
      )}
    >
      <section
        aria-label={label}
        style={
          aspect
            ? // As wide as there is room, and never so wide that the picture gets too tall for it.
              { width: `min(100cqw, max(16rem, (100cqh - 9.5rem) * ${aspect}))` }
            : undefined
        }
        className={cn(
          'flex min-h-0 flex-col overflow-hidden rounded-2xl bg-(--bw-strip) shadow-lift',
          !aspect && 'w-full flex-1'
        )}
      >
        <BrowserTabStrip
          tabs={tabs}
          activeId={activeId}
          panelId={panelId}
          locked={locked}
          canAdd={canAdd}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onNew={newTab}
          tools={windowTools}
          bar={bar}
        />
        <BrowserToolbar
          tabId={activeId}
          address={address}
          canBack={canBack}
          canForward={canForward}
          loading={loading}
          locked={locked}
          wrong={notAnAddress}
          onBack={onBack}
          onForward={onForward}
          onReload={onReload}
          onGo={onGo}
          onNotAnAddress={setNotAnAddress}
          addressRef={addressField}
          tools={tools}
        />
        {/* Said aloud when it appears; the row itself is always there for that. */}
        <div role="alert" className="shrink-0 bg-(--bw-bar)">
          {line ? (
            <p
              data-testid="browser-notice"
              className="flex items-center gap-2 px-4 pb-2 text-xs text-muted-foreground"
            >
              <Info className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{line}</span>
            </p>
          ) : null}
        </div>
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={activeId ? `${panelId}-${activeId}` : undefined}
          style={aspect ? { aspectRatio: String(aspect) } : undefined}
          className={cn(
            // The page is a window of its own on the desktop, with square corners:
            // the frame's own colour runs around it so its corners stay round.
            'relative min-h-0 overflow-hidden bg-(--bw-bar) p-[5px] pt-0',
            !aspect && 'flex-1'
          )}
        >
          <div className="relative size-full overflow-hidden border-t border-border bg-card">
            <div hidden={blank} className="absolute inset-0">
              {children}
            </div>
            {blank && <BrowserStartPage />}
            {status && !blank ? (
              <CornerNote data-testid="browser-status" title={status}>
                {status}
              </CornerNote>
            ) : null}
          </div>
        </div>
      </section>
      <BrowserControlPill
        control={control}
        waiting={waiting}
        live={live}
        enlarged={enlarged}
        onTakeOver={onTakeOver}
        onHandBack={onHandBack}
        onEnlarge={onEnlarge}
        switchRef={passButton}
        enlargeRef={sizeButton}
      />
    </div>
  )
}
