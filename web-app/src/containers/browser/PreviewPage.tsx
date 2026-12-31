import { useState } from 'react'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useNativeWebPreview } from '@/hooks/useNativeWebPreview'
import { tabUrl, type PreviewTab } from '@/hooks/useWebPreview'
import { useTranslation } from '@/i18n/react-i18next-compat'

const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups'

/**
 * `allow-scripts` + `allow-same-origin` lets a framed page remove its own
 * sandbox when it is served from the app's origin, so such a page (or an
 * unparseable url) is never framed.
 */
function isAppOrigin(url: string): boolean {
  try {
    const origin = new URL(url, window.location.href).origin
    return (
      origin === window.location.origin ||
      origin === 'tauri://localhost' ||
      origin === 'http://tauri.localhost' ||
      origin === 'https://tauri.localhost'
    )
  } catch {
    return true
  }
}

/**
 * The page of one tab of the pane. On the desktop it is a native child webview
 * laid over this box (so sites that forbid framing still render); the sandboxed
 * iframe is the fallback when that is unavailable. A tab that is not in front
 * keeps its page and is only not seen.
 */
export function PreviewPage({
  tab,
  active,
  suspended,
}: {
  tab: PreviewTab
  active: boolean
  /** Something needs the screen; the page steps aside (keeping what it is). */
  suspended: boolean
}) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const url = tabUrl(tab)
  const mode = useNativeWebPreview({
    id: tab.id,
    enabled: !!url,
    url,
    reloadNonce: tab.reloads,
    container: viewport,
    active,
    suspended,
  })
  if (!url) return null
  return (
    <div hidden={!active} data-testid="preview-page" className="flex size-full flex-col">
      {mode === 'iframe' ? (
        <>
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {t('common:webPreview.blockedBanner')}
            </span>
            <button
              type="button"
              className="shrink-0 underline"
              onClick={() => void serviceHub.opener().openUrl(url)}
            >
              {t('common:webPreview.openExternal')}
            </button>
          </div>
          {isAppOrigin(url) ? (
            <div data-testid="wp-same-origin" className="min-h-0 w-full flex-1 bg-card" />
          ) : (
            <iframe
              key={`${url}#${tab.reloads}`}
              title={url}
              src={url}
              sandbox={SANDBOX}
              className="min-h-0 w-full flex-1 border-0 bg-card"
            />
          )}
        </>
      ) : (
        // The native webview is positioned over this box.
        <div
          ref={setViewport}
          data-testid="wp-native-viewport"
          className="min-h-0 w-full flex-1 bg-card"
        />
      )}
    </div>
  )
}
