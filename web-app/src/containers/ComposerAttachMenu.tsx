/* eslint-disable react-refresh/only-export-components */
import type { RefObject } from 'react'
import {
  ImageIcon,
  Loader2,
  Music,
  Paperclip,
  PlusIcon,
  Video,
  type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  COMPOSER_ICON,
  COMPOSER_ICON_BUTTON,
} from '@/containers/composerIconButton'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

export type AttachHandlers = {
  onPickImages: () => void
  onPickAudio: () => void
  onPickVideo: () => void
  onPickDocuments: () => void
  ingestingDocs: boolean
}

/** What can be attached, shared by the + menu and a phone's + sheet. */
export function attachChoices(
  t: (key: string) => string,
  h: AttachHandlers
): { key: string; icon: LucideIcon; label: string; onPick: () => void }[] {
  return [
    { key: 'files', icon: ImageIcon, label: t('common:attachFiles.addFilesOrImages'), onPick: h.onPickImages },
    { key: 'audio', icon: Music, label: t('chat:composer.addAudio'), onPick: h.onPickAudio },
    { key: 'video', icon: Video, label: t('chat:composer.addVideo'), onPick: h.onPickVideo },
    {
      key: 'documents',
      icon: h.ingestingDocs ? Loader2 : Paperclip,
      label: h.ingestingDocs ? t('chat:composer.indexingDocs') : t('chat:composer.addDocs'),
      onPick: h.onPickDocuments,
    },
  ]
}

/**
 * The composer's + menu: files or images, audio, video and documents. Not
 * gated on vision: text and code are attachable to any model, and hiding the
 * only entry point behind an image capability left text-only models with no
 * way to attach anything at all.
 */
export function ComposerAttachMenu({
  disabled,
  fileInputRef,
  accept,
  onFileChange,
  ...handlers
}: AttachHandlers & {
  disabled: boolean
  /** The hidden input behind "files or images" outside the desktop app. */
  fileInputRef: RefObject<HTMLInputElement | null>
  accept: string
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void
}) {
  const { t } = useTranslation()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('common:attachments')}
          disabled={disabled}
          data-testid="composer-attach"
          className={COMPOSER_ICON_BUTTON}
        >
          <PlusIcon className={COMPOSER_ICON} aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {attachChoices(t, handlers).map(({ key, icon: Icon, label, onPick }) => (
          <DropdownMenuItem key={key} onClick={onPick}>
            <Icon
              className={cn(
                'size-4 text-muted-foreground',
                Icon === Loader2 && 'motion-safe:animate-spin'
              )}
            />
            <span>{label}</span>
            {key === 'files' && (
              <input
                type="file"
                ref={fileInputRef}
                className="hidden"
                multiple
                accept={accept}
                onChange={onFileChange}
              />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
