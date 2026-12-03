import { useEffect, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useThreads } from '@/hooks/useThreads'
import { chatFoldersOf } from '@/lib/chatFolders'
import {
  createCoworkFromConversion,
  loadChatConversion,
  type ChatConversion,
} from '@/lib/convertChatToCowork'
import { isPlatformTauri } from '@/lib/platform/utils'
import { isServerTransport } from '@/lib/serverTransportFlag'
import { pickServerFolder } from '@/lib/serverFolderPicker'
import { route } from '@/constants/routes'

type Props = {
  threadId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** When given, the dialog also offers to delete the chat once converted. */
  onDeleteChat?: () => void
}

/** Whether `path` is a folder on this machine; true where that cannot be asked. */
async function folderExists(path: string): Promise<boolean> {
  if (!isPlatformTauri() || isServerTransport()) return true
  try {
    const { fs } = await import('@janhq/core')
    if (typeof fs?.fileStat !== 'function') return true
    const stat = await fs.fileStat(path)
    return Boolean(stat?.isDirectory)
  } catch {
    return false
  }
}

/**
 * Continue a chat in Cowork: says what carries over and what does not, offers
 * a workspace folder (the chat's own, or the one its tool calls worked in),
 * and opens the new session. The chat is left as it is unless the caller
 * offers, and the user picks, deleting it.
 */
export function ConvertToCoworkDialog({
  threadId,
  open,
  onOpenChange,
  onDeleteChat,
}: Props) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const navigate = useNavigate()
  const [plan, setPlan] = useState<ChatConversion | null | undefined>(undefined)
  const [folder, setFolder] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    setPlan(undefined)
    setFolder(null)
    void (async () => {
      const next = await loadChatConversion(threadId, (id) =>
        serviceHub.messages().fetchMessages(id)
      ).catch(() => null)
      if (!live) return
      setPlan(next)
      const thread = useThreads.getState().threads[threadId]
      const guess = chatFoldersOf(thread)[0] ?? next?.folderGuess ?? null
      if (guess && (await folderExists(guess)) && live) setFolder(guess)
    })()
    return () => {
      live = false
    }
  }, [open, threadId, serviceHub])

  const pickFolder = async () => {
    const picked = isServerTransport()
      ? await pickServerFolder()
      : await serviceHub.dialog().open({ directory: true })
    if (typeof picked === 'string') setFolder(picked)
  }

  const convert = (deleteChat: boolean) => {
    if (!plan) return
    onOpenChange(false)
    createCoworkFromConversion(plan, folder)
    if (deleteChat) onDeleteChat?.()
    toast.success(t('chat:convertToCowork.done'))
    navigate({ to: route.cowork })
  }

  const losses = plan?.losses
  const notes = losses
    ? [
        losses.attachments > 0 &&
          t('chat:convertToCowork.lostAttachments', { count: losses.attachments }),
        losses.toolImages > 0 &&
          t('chat:convertToCowork.lostToolImages', { count: losses.toolImages }),
        losses.unfinishedToolCalls > 0 &&
          t('chat:convertToCowork.unfinishedCalls', {
            count: losses.unfinishedToolCalls,
          }),
      ].filter((x): x is string => Boolean(x))
    : []

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('chat:convertToCowork.title')}</DialogTitle>
          <DialogDescription>
            {t('chat:convertToCowork.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm" data-testid="convert-summary">
          {plan === undefined && (
            <p className="text-muted-foreground">{t('chat:convertToCowork.loading')}</p>
          )}
          {plan === null && (
            <p className="text-destructive">{t('chat:convertToCowork.failed')}</p>
          )}
          {plan && (
            <>
              <p>
                {t('chat:convertToCowork.carries', {
                  messages: plan.counts.messages,
                  tools: plan.counts.toolCalls,
                })}
                {plan.model && (
                  <>
                    {' '}
                    {t('chat:convertToCowork.model', { model: plan.model.id })}
                  </>
                )}
              </p>
              <div className="flex flex-col gap-1.5">
                <span className="text-muted-foreground text-xs">
                  {t('chat:convertToCowork.folder')}
                </span>
                <div className="flex items-center gap-2">
                  <code
                    className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs"
                    title={folder ?? undefined}
                    data-testid="convert-folder"
                  >
                    {folder ?? t('chat:convertToCowork.noFolder')}
                  </code>
                  <Button size="sm" variant="outline" onClick={() => void pickFolder()}>
                    {t('chat:convertToCowork.chooseFolder')}
                  </Button>
                  {folder && (
                    <Button size="sm" variant="ghost" onClick={() => setFolder(null)}>
                      {t('chat:convertToCowork.clearFolder')}
                    </Button>
                  )}
                </div>
              </div>
              {notes.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-muted-foreground"
                  data-testid="convert-losses"
                >
                  {notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('common:cancel')}
          </Button>
          {onDeleteChat && (
            <Button
              variant="destructive"
              data-testid="convert-delete-chat"
              disabled={!plan}
              onClick={() => convert(true)}
            >
              {t('chat:convertToCowork.delete')}
            </Button>
          )}
          <Button
            data-testid="convert-keep-chat"
            disabled={!plan}
            onClick={() => convert(false)}
          >
            {t('chat:convertToCowork.keep')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
