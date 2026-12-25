import type { ReactNode, RefObject } from 'react'
import { PlusIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer'
import {
  attachChoices,
  type AttachHandlers,
} from '@/containers/ComposerAttachMenu'
import {
  COMPOSER_ICON,
  COMPOSER_ICON_BUTTON,
} from '@/containers/composerIconButton'
import {
  ShellToggleRow,
  type ShellToggle,
} from '@/containers/ShellToggleRow'
import {
  WebSearchToggleRow,
  type WebSearchToggle,
} from '@/containers/WebSearchToggleRow'
import { useTranslation } from '@/i18n/react-i18next-compat'

/** One setting in the sheet: its name on the left, its control on the right. */
export function PlusSheetRow({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-3 pl-3">
      <span className="min-w-0 flex-1 text-sm text-foreground">{label}</span>
      <div className="flex min-w-0 max-w-[60%] shrink justify-end">{children}</div>
    </div>
  )
}

/**
 * On a phone the message box has one button for everything that is not the
 * model, the microphone or Send: what can be attached, then what shapes the
 * next message. A desktop shows the same controls in the box and under it.
 */
export function ComposerPlusSheet({
  attach,
  attachDisabled,
  fileInputRef,
  accept,
  onFileChange,
  webSearch,
  shell,
  rows,
  controls,
}: {
  /** Omitted where nothing can be attached (agent mode). */
  attach?: AttachHandlers
  attachDisabled: boolean
  fileInputRef: RefObject<HTMLInputElement | null>
  accept: string
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  webSearch?: WebSearchToggle
  shell?: ShellToggle
  /** Settings with a name of their own. */
  rows?: ReactNode
  /** The composer's icon buttons; each is a row named by its own label. */
  controls?: ReactNode
}) {
  const { t } = useTranslation()
  const title = `${t('common:attachments')}, ${t('common:composerOptions')}`
  return (
    <>
      {/* Outside the sheet: it is closed by the time a file has been picked. */}
      <input
        type="file"
        ref={fileInputRef}
        className="hidden"
        multiple
        accept={accept}
        onChange={onFileChange}
        aria-hidden
        tabIndex={-1}
      />
      <Drawer>
        <DrawerTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={title}
            data-testid="composer-plus"
            className={`${COMPOSER_ICON_BUTTON} size-10 rounded-full bg-secondary shadow-[inset_0_0_0_0.8px_var(--border)] pointer-coarse:size-10 dark:bg-accent`}
          >
            <PlusIcon className="size-5" aria-hidden />
          </Button>
        </DrawerTrigger>
        <DrawerContent
          aria-describedby={undefined}
          data-testid="composer-plus-sheet"
          className="bg-popover"
        >
          <DrawerTitle className="sr-only">{title}</DrawerTitle>
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {attach && (
              <div className="grid grid-cols-4 gap-2">
                {attachChoices(t, attach).map(({ key, icon: Icon, label, onPick }) => (
                  <DrawerClose asChild key={key}>
                    <button
                      type="button"
                      disabled={attachDisabled}
                      data-testid={`composer-attach-${key}`}
                      onClick={onPick}
                      className="flex min-w-0 flex-col items-center gap-2 rounded-xl bg-secondary px-1 py-3 text-center text-xs leading-tight text-secondary-foreground outline-hidden transition-[background-color,scale] duration-150 active:scale-[.96] focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-45"
                    >
                      <Icon className={COMPOSER_ICON} aria-hidden />
                      <span className="w-full break-words">{label}</span>
                    </button>
                  </DrawerClose>
                ))}
              </div>
            )}
            <div className="flex flex-col divide-y divide-border">
              {webSearch && (
                <WebSearchToggleRow {...webSearch} className="h-12 px-3 text-sm" />
              )}
              {shell && <ShellToggleRow {...shell} className="h-12 px-3 text-sm" />}
              {rows}
              {controls && (
                <div className="plus-sheet-controls flex flex-col divide-y divide-border">
                  {controls}
                </div>
              )}
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}
