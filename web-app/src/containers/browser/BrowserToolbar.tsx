import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { ArrowLeft, ArrowRight, Globe, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { toWebAddress } from '@/lib/browserAddress'
import { cn } from '@/lib/utils'

/**
 * Back, forward, reload and the address. While Flint has control (`locked`) the
 * address can be read and copied, and the rest waits until the user takes over.
 */
export function BrowserToolbar({
  tabId,
  address,
  canBack,
  canForward,
  loading = false,
  locked = false,
  wrong,
  onBack,
  onForward,
  onReload,
  onGo,
  onNotAnAddress,
  addressRef,
  tools,
}: {
  /** The tab in front. */
  tabId: string | null
  /** Where it is; empty on the start page. */
  address: string
  canBack: boolean
  canForward: boolean
  loading?: boolean
  locked?: boolean
  /** What was entered last is no address. */
  wrong: boolean
  onBack: () => void
  onForward: () => void
  onReload: () => void
  /** Always a whole http(s) address. */
  onGo: (url: string) => void
  /** Something that is no address was entered, or it is being changed again. */
  onNotAnAddress: (wrong: boolean) => void
  addressRef: Ref<HTMLInputElement>
  tools?: ReactNode
}) {
  const { t } = useTranslation()
  const button = (label: string, icon: ReactNode, onClick: () => void, enabled: boolean, testId: string) => (
    <Button
      variant="ghost"
      size="icon-sm"
      disabled={locked || !enabled}
      aria-label={label}
      title={label}
      data-testid={testId}
      onClick={onClick}
      className="rounded-full"
    >
      {icon}
    </Button>
  )
  return (
    <div className="flex h-11 shrink-0 items-center gap-0.5 bg-(--bw-bar) px-2">
      {button(t('common:webPreview.back'), <ArrowLeft className="size-4" aria-hidden />, onBack, canBack, 'browser-back')}
      {button(t('common:webPreview.forward'), <ArrowRight className="size-4" aria-hidden />, onForward, canForward, 'browser-forward')}
      {button(
        t('common:webPreview.reload'),
        <RotateCw className={cn('size-4', loading && 'motion-safe:animate-spin')} aria-hidden />,
        onReload,
        !!address,
        'browser-reload'
      )}
      <AddressBar
        tabId={tabId}
        address={address}
        locked={locked}
        wrong={wrong}
        inputRef={addressRef}
        onGo={onGo}
        onNotAnAddress={onNotAnAddress}
      />
      {tools}
    </div>
  )
}

function AddressBar({
  tabId,
  address,
  locked,
  wrong,
  inputRef,
  onGo,
  onNotAnAddress,
}: {
  tabId: string | null
  address: string
  locked: boolean
  wrong: boolean
  inputRef: Ref<HTMLInputElement>
  onGo: (url: string) => void
  onNotAnAddress: (wrong: boolean) => void
}) {
  const { t } = useTranslation()
  // What is being typed, until the page has gone there or another tab is in
  // front. An address that was refused stays, to be put right; so does one still
  // being typed when the page moves on by itself.
  const [draft, setDraft] = useState<string | null>(null)
  const [sent, setSent] = useState(false)
  const [at, setAt] = useState({ tabId, address })
  if (at.tabId !== tabId || at.address !== address) {
    setAt({ tabId, address })
    if (sent || at.tabId !== tabId) {
      setSent(false)
      setDraft(null)
    }
  }
  // The first click selects the whole address; a later one places the cursor.
  const fresh = useRef(false)
  const mark = (is: boolean) => {
    if (is !== wrong) onNotAnAddress(is)
  }
  useEffect(() => {
    if (locked) setDraft(null)
  }, [locked])
  return (
    <form
      className="mx-1 min-w-0 flex-1"
      onSubmit={(e) => {
        e.preventDefault()
        if (locked) return
        const url = toWebAddress(draft ?? address)
        mark(url === null)
        if (url === null) return
        // The page it is at already is asked for again; nothing changes then.
        setDraft(url === address ? null : url)
        setSent(true)
        onGo(url)
        // If it is refused, the next one can be typed over it.
        const [input] = e.currentTarget.elements
        requestAnimationFrame(() => input === document.activeElement && (input as HTMLInputElement).select())
      }}
    >
      <label
        className={cn(
          'flex h-8 items-center gap-2 rounded-full border border-transparent bg-(--bw-field) pr-3 pl-2.5 text-fg-2 transition-[border-color,box-shadow,background-color] duration-150',
          !locked &&
            'hover:border-border-strong focus-within:border-info focus-within:bg-card focus-within:shadow-[inset_0_0_0_1px_var(--info)] hover:focus-within:border-info',
          wrong && 'border-destructive focus-within:border-destructive focus-within:shadow-[inset_0_0_0_1px_var(--destructive)]'
        )}
      >
        <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          ref={inputRef}
          data-testid="browser-address"
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          readOnly={locked}
          aria-label={t('browser-agent:window.address')}
          aria-invalid={wrong || undefined}
          title={locked ? t('browser-agent:window.takeOverFirst') : undefined}
          placeholder={locked ? undefined : t('browser-agent:window.addressHint')}
          value={draft ?? address}
          onChange={(e) => {
            fresh.current = false
            setDraft(e.target.value)
            setSent(false)
            mark(false)
          }}
          onFocus={(e) => {
            fresh.current = true
            e.currentTarget.select()
          }}
          onMouseUp={(e) => {
            // The browser would put the cursor where the first click was.
            if (fresh.current && e.currentTarget.selectionStart === e.currentTarget.selectionEnd) {
              e.currentTarget.select()
            }
            fresh.current = false
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || draft === null) return
            // Back to where the page is, before Escape means anything else.
            e.preventDefault()
            e.stopPropagation()
            setDraft(null)
            mark(false)
            const input = e.currentTarget
            requestAnimationFrame(() => input.select())
          }}
          onBlur={() => {
            if (draft?.trim() === '' || draft === address) setDraft(null)
          }}
          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-hidden placeholder:text-muted-foreground"
        />
      </label>
    </form>
  )
}
