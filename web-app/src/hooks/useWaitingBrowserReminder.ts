import { useEffect } from 'react'
import { listen } from '@tauri-apps/api/event'
import { toast } from 'sonner'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { controlAgentBrowser } from '@/lib/browserTakeover'
import { isMainWindow } from '@/lib/mainWindow'
import { isTauriBuild } from '@/lib/platform/tauriBuild'

export const BROWSER_WAITING_EVENT = 'browser-tool-waiting'

/**
 * The user took Flint's own browser over and then looked at something else, so
 * the window that says "Flint is waiting" is not there to be seen. Says so
 * wherever they are, with the way to hand the browser back.
 */
export function useWaitingBrowserReminder(): void {
  const { t } = useTranslation()
  useEffect(() => {
    if (!isTauriBuild() || !isMainWindow()) return
    let stop: (() => void) | undefined
    let live = true
    listen<{ run: string; waiting: boolean }>(BROWSER_WAITING_EVENT, ({ payload }) => {
      const id = `browser-waiting-${payload.run}`
      if (!payload.waiting) {
        toast.dismiss(id)
        return
      }
      toast.info(t('browser-agent:window.waiting'), {
        id,
        description: t('common:browserToolMirror.title'),
        duration: Infinity,
        action: {
          label: t('browser-agent:pane.handBack'),
          onClick: () => void controlAgentBrowser(payload.run, false).catch(() => {}),
        },
      })
    })
      .then((u) => (live ? (stop = u) : u()))
      .catch(() => {})
    return () => {
      live = false
      stop?.()
    }
  }, [t])
}
