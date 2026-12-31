import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { Button } from '@/components/ui/button'
import { AgentPagePicture } from '@/containers/browser/AgentPagePicture'
import { BrowserFrame, type BrowserFrameHandle } from '@/containers/browser/BrowserFrame'
import { useEnlarged, useLarge } from '@/containers/browser/useEnlarged'
import { useNotice } from '@/containers/browser/useNotice'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  isLive,
  useBrowserToolMirror,
  useBrowserToolMirrorListening,
  useBrowserToolWatching,
} from '@/hooks/useBrowserToolMirror'
import { useNeedsApproval } from '@/hooks/useNeedsApproval'
import {
  actInAgentBrowser,
  controlAgentBrowser,
  refusalText,
  type BrowserAction,
  type BrowserRefusal,
} from '@/lib/browserTakeover'
import { useSecondClock } from '@/lib/sharedClock'

/** What the browser's own window shows of a page, until a picture says better. */
const PAGE_ASPECT = 1264 / 705

/**
 * The agent's own browser, in the same window as the shared preview.
 *
 * It is not a browser: it shows what the backend reports about the agent's
 * separate, confined browser -- tabs, address, the last action -- and the live
 * picture of its page. The page is never loaded here and nothing is scripted,
 * so it has no way into Flint's own preview webview or profile. A user who
 * takes over drives that browser from here (`browser/AgentPagePicture`).
 *
 * Listens whenever it is mounted, renders nothing until the agent has used its
 * browser, and asks the backend for pictures only while it is showing one.
 */
export function AgentBrowserWindow({
  sessionId,
  onHide,
  className,
}: {
  sessionId: string | null | undefined
  /** Hide the window (the agent's next use brings it back). */
  onHide?: () => void
  className?: string
}) {
  const there = useBrowserToolMirror((s) => !!sessionId && !!s.byId[sessionId])
  useBrowserToolMirrorListening()
  useBrowserToolWatching(there ? sessionId : null)
  if (!sessionId || !there) return null
  return <AgentWindow key={sessionId} sessionId={sessionId} onHide={onHide} className={className} />
}

function AgentWindow({
  sessionId,
  onHide,
  className,
}: {
  sessionId: string
  onHide?: () => void
  className?: string
}) {
  const { t } = useTranslation()
  // Everything but the picture, which changes many times a second.
  const { runId, url, title, action, window: state } = useBrowserToolMirror(
    useShallow((s) => {
      const { runId, url, title, action, window } = s.byId[sessionId]
      return { runId, url, title, action, window }
    })
  )
  // "Live" is read off the clock, so it has to be re-read as time passes.
  const now = useSecondClock()
  const live = useBrowserToolMirror((s) => isLive(s.byId[sessionId], now))
  const [wantLarge, setWantLarge] = useState(false)
  const [aspect, setAspect] = useState(PAGE_ASPECT)
  const [notice, say] = useNotice()
  const frame = useRef<BrowserFrameHandle>(null)
  const large = useRef<HTMLDivElement>(null)
  const asked = useNeedsApproval(sessionId)
  const [enlarged, enlarge] = useLarge(wantLarge, asked, (on) => {
    setWantLarge(on)
    // The window is drawn somewhere else now; the focus goes along.
    requestAnimationFrame(() => frame.current?.focusPill())
  })

  const user = state?.control === 'user'
  const refused = useCallback(
    (why: unknown) => {
      if ((why as BrowserRefusal | null)?.code !== 'ended') {
        say(refusalText(why, t))
        return
      }
      // It is gone, and nobody was here to hear of it.
      const { byId, clear } = useBrowserToolMirror.getState()
      if (!byId[sessionId]) return
      clear(sessionId)
      toast.info(refusalText(why, t), { id: 'agent-browser-closed' })
    },
    [say, t, sessionId]
  )
  const act = (what: BrowserAction) => void actInAgentBrowser(runId, what).catch(refused)
  const pass = (toUser: boolean) => void controlAgentBrowser(runId, toUser).catch(refused)
  useEnlarged(large, enlarged, () => enlarge(false))

  // What the page tried in vain. The one there was before the window is old news.
  const seen = useRef(state?.refused?.seq)
  useEffect(() => {
    const last = state?.refused
    if (!last || last.seq === seen.current) return
    seen.current = last.seq
    refused(last.why)
  }, [state?.refused, refused])

  const tabs = state?.tabs.length ? state.tabs : [{ id: 't1', title, active: true }]
  const view = (
    <BrowserFrame
      handle={frame}
      label={t('common:browserToolMirror.title')}
      className={enlarged ? 'size-full' : cn('w-full', className)}
      aspect={aspect}
      tabs={tabs.map((tab) => ({ ...tab, loading: tab.active && state?.loading }))}
      activeId={tabs.find((tab) => tab.active)?.id ?? tabs[0].id}
      canAdd={tabs.length < MAX_TABS}
      address={state ? state.address : url}
      canBack={state?.canBack ?? false}
      canForward={state?.canForward ?? false}
      loading={state?.loading}
      control={user ? 'user' : 'flint'}
      waiting={state?.waiting}
      live={live}
      enlarged={enlarged}
      notice={notice}
      status={!user && action ? t('common:browserToolMirror.lastAction', { action }) : undefined}
      onSelectTab={(id) => act({ type: 'switchTab', id })}
      onCloseTab={(id) => act({ type: 'closeTab', id })}
      onNewTab={() => act({ type: 'newTab' })}
      onBack={() => act({ type: 'back' })}
      onForward={() => act({ type: 'forward' })}
      onReload={() => act({ type: 'reload' })}
      onGo={(to) => {
        say('')
        act({ type: 'go', url: to })
      }}
      onTakeOver={() => pass(true)}
      onHandBack={() => pass(false)}
      onEnlarge={enlarge}
      windowTools={
        onHide && !user && !enlarged ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full"
            data-testid="abw-hide"
            aria-label={t('common:browserToolMirror.hide')}
            title={t('common:browserToolMirror.hide')}
            onClick={onHide}
          >
            <X className="size-4" aria-hidden />
          </Button>
        ) : null
      }
    >
      <AgentPagePicture
        sessionId={sessionId}
        run={runId}
        hands={user}
        onAspect={setAspect}
        onLeave={() => frame.current?.focusPill()}
        onAddress={() => frame.current?.focusAddress()}
        onNewTab={() => frame.current?.newTab()}
        onRefused={refused}
      />
    </BrowserFrame>
  )
  return (
    <div data-testid="agent-browser-window" className={enlarged ? 'hidden' : 'contents'}>
      {!enlarged && view}
      {enlarged &&
        createPortal(
          // Below every dialog and menu: a question of the app is asked over it.
          <div data-testid="agent-browser-large" className="fixed inset-0 z-[49]">
            <button
              type="button"
              tabIndex={-1}
              aria-hidden
              onClick={() => enlarge(false)}
              className="absolute inset-0 cursor-default bg-scrim motion-safe:animate-fade-in"
            />
            <div
              ref={large}
              role="dialog"
              aria-modal="true"
              data-state="open"
              aria-label={t('common:browserToolMirror.title')}
              className="absolute inset-x-[3vw] top-[4vh] bottom-[3vh]"
            >
              {view}
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}

/** As many as the backend keeps (`browser::session::MAX_TABS`). */
const MAX_TABS = 8
