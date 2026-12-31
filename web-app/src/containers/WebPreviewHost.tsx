import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AppWindow,
  Copy,
  EllipsisVertical,
  GripVertical,
  Globe,
  PanelRight,
  PictureInPicture2,
  ScanEye,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { BrowserFrame, type BrowserFrameHandle } from '@/containers/browser/BrowserFrame'
import { PreviewPage } from '@/containers/browser/PreviewPage'
import { useEnlarged, useLarge } from '@/containers/browser/useEnlarged'
import { useNotice } from '@/containers/browser/useNotice'
import { ResizeHandle, useResizeHandle } from '@/containers/CoworkSidePanel'
import { useFloatingWindow, type ResizeEdge } from '@/hooks/useFloatingWindow'
import { MAX_PREVIEW_TABS, tabUrl, useWebPreview } from '@/hooks/useWebPreview'
import { useWebPreviewSettings } from '@/hooks/useWebPreviewSettings'
import { useServiceHub } from '@/hooks/useServiceHub'
import { shouldIntercept } from '@/lib/webPreview'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useBrowserVerify } from '@/hooks/useBrowserVerify'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useCoworkView } from '@/hooks/useCoworkView'
import { isLocalAppUrl } from '@/lib/browserVerify'
import { applyAnswer } from '@/lib/browserAgent'
import { clampPanelWidth, maxPanelWidth, PANEL_DEFAULT_W } from '@/lib/inspectorWidth'
import { useBrowserAgentPrompt } from '@/hooks/useBrowserAgentPrompt'
import { useNeedsApproval } from '@/hooks/useNeedsApproval'
import { useWaitingBrowserReminder } from '@/hooks/useWaitingBrowserReminder'
import {
  allApprovalRequests,
  useToolApprovalRequests,
} from '@/hooks/useToolApprovalRequests'
import {
  resumeBrowserAgent,
  stopBrowserAgent,
  useBrowserAgentEvents,
  useBrowserAgentPane,
  useNewPreviewTabs,
} from '@/hooks/useBrowserAgentPane'

// Invisible hit areas on every edge and corner, like a normal window frame.
const EDGES: { edge: ResizeEdge; cls: string }[] = [
  { edge: 'n', cls: 'top-0 left-3 right-3 h-1.5 cursor-n-resize' },
  { edge: 's', cls: 'bottom-0 left-3 right-3 h-1.5 cursor-s-resize' },
  { edge: 'w', cls: 'left-0 top-3 bottom-3 w-1.5 cursor-w-resize' },
  { edge: 'e', cls: 'right-0 top-3 bottom-3 w-1.5 cursor-e-resize' },
  { edge: 'nw', cls: 'top-0 left-0 size-3 cursor-nw-resize' },
  { edge: 'ne', cls: 'top-0 right-0 size-3 cursor-ne-resize' },
  { edge: 'sw', cls: 'bottom-0 left-0 size-3 cursor-sw-resize' },
  { edge: 'se', cls: 'bottom-0 right-0 size-4 cursor-se-resize' },
]

/**
 * App-wide in-app web preview, which is also the browser the user and Flint
 * share. Mounted once at the root. Installs a capture-phase click listener that
 * opens qualifying external links in it, and shows it at the side, as a
 * floating window or large over the app. Renders nothing while closed.
 */
export function WebPreviewHost() {
  const { t } = useTranslation()
  const open = useWebPreview((s) => s.open)
  const interceptLinks = useWebPreviewSettings((s) => s.interceptLinks)
  const flintDrives = useBrowserAgentPane((s) => s.active)
  const [notice, say] = useNotice()
  // No toast can be seen over the large view: its page lies above everything.
  const warn = (text: string, more: { id: string; description?: string }) => {
    if (useWebPreview.getState().enlarged) say(text)
    else toast.warning(text, more)
  }
  useWaitingBrowserReminder()
  useBrowserAgentEvents(
    ({ url, reason }) =>
      warn(t('browser-agent:pane.blocked', { reason }), {
        description: url,
        id: 'browser-agent-blocked',
      }),
    // A page tried to send the pane to a site nobody approved: it was stopped
    // before anything was requested. Ask; if allowed, go there now.
    ({ url, host, tab }) => {
      void (async () => {
        const answer = await useBrowserAgentPrompt.getState().request({
          url,
          host,
          tool: 'browser_open',
        })
        if (await applyAnswer(host, answer)) {
          useWebPreview.getState().navigate(url, tab, true)
        }
      })()
    }
  )
  useNewPreviewTabs(() =>
    warn(t('browser-agent:window.tooManyTabs', { most: MAX_PREVIEW_TABS }), {
      id: 'web-preview-tabs',
    })
  )

  useEffect(() => {
    // While Flint is using the pane a link is not put in its way: it opens in
    // the user's own browser, as with the setting off.
    if (!interceptLinks || flintDrives) return
    const onClick = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.('a[href]') as
        | HTMLAnchorElement
        | null
      const anchor = el
        ? { href: el.href, target: el.target, origin: el.origin }
        : null
      if (
        shouldIntercept(
          {
            defaultPrevented: e.defaultPrevented,
            button: e.button,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
          },
          anchor,
          window.location.origin
        )
      ) {
        e.preventDefault()
        useWebPreview.getState().openUrl(anchor!.href)
      }
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [interceptLinks, flintDrives])

  return open ? <PreviewWindow notice={notice} /> : null
}

function PreviewWindow({ notice }: { notice: string }) {
  const { t } = useTranslation()
  const surface = useWebPreview((s) => s.surface)
  const tabs = useWebPreview((s) => s.tabs)
  const activeId = useWebPreview((s) => s.activeId)
  const front = tabs.find((tab) => tab.id === activeId)
  const url = tabUrl(front)
  const driving = useBrowserAgentPane((s) => s.active)
  const paused = useBrowserAgentPane((s) => s.paused)
  const waiting = useBrowserAgentPane((s) => s.waiting)
  // A question waiting for the user (a tool approval, a site to allow) needs
  // the whole screen: the native view is a window of its own that no DOM
  // overlay can cover, so it steps aside, and so does the window around it,
  // until the question is answered. The page and its history stay as they are.
  const questionWaiting = useToolApprovalRequests(
    (s) => allApprovalRequests(s).length > 0
  )
  const siteQuestionWaiting = useBrowserAgentPrompt((s) => s.queue.length > 0)
  const suspended = questionWaiting || siteQuestionWaiting
  // An ask card or a plan is answered in its conversation, which has room beside
  // the window but not under the large one.
  const frame = useRef<BrowserFrameHandle>(null)
  const askedHere = useNeedsApproval(useCoworkSessions((s) => s.currentId) ?? undefined)
  const [enlarged, enlarge] = useLarge(useWebPreview((s) => s.enlarged), askedHere, (on) => {
    useWebPreview.getState().setEnlarged(on)
    // The button is the same one, but the page moves under the focus.
    requestAnimationFrame(() => frame.current?.focusPill())
  })

  const shell = useRef<HTMLDivElement | null>(null)
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  const setShell = useCallback((el: HTMLDivElement | null) => {
    shell.current = el
    setShellEl(el)
  }, [])
  // There is no way around the large one.
  usePublishedRect(enlarged ? null : shellEl)
  const floating = useFloatingWindow()
  const [width, setWidth] = useState(PANEL_DEFAULT_W)
  const side = useResizeHandle({
    width,
    setWidth: (w) => setWidth(clampPanelWidth(w, 0)),
    expanded: false,
    setExpanded: () => {},
    container: 0,
  })
  useEnlarged(shell, enlarged && !suspended, () => enlarge(false))

  const pip = surface === 'pip' && !enlarged
  const preview = useWebPreview.getState
  const close = () => {
    preview().close()
    // There is nothing left to have control of: Flint may go on.
    if (paused) void resumeBrowserAgent().catch(() => {})
  }
  return (
    <>
      {enlarged && !suspended && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          data-testid="wp-scrim"
          onClick={() => enlarge(false)}
          className="fixed inset-0 z-[48] cursor-default bg-scrim motion-safe:animate-fade-in"
        />
      )}
      <div
        // One element for all three places, so the page in it is not loaded
        // again when it moves from one to the other.
        ref={setShell}
        data-testid="wp-window"
        data-place={enlarged ? 'large' : surface}
        data-suspended={suspended ? '' : undefined}
        role={enlarged ? 'dialog' : undefined}
        aria-modal={enlarged || undefined}
        aria-label={enlarged ? t('common:webPreview.title') : undefined}
        style={
          enlarged
            ? undefined
            : pip
              ? {
                  left: floating.rect.x,
                  top: floating.rect.y,
                  width: floating.rect.w,
                  height: floating.rect.h,
                }
              : { width }
        }
        className={cn(
          'flex flex-col',
          enlarged
            ? // Below every dialog and menu: a question of the app is asked over it.
              'fixed inset-x-[3vw] top-[4vh] bottom-[3vh] z-[49]'
            : pip
              ? 'fixed z-[60] rounded-[22px] bg-background p-1.5 shadow-pop'
              : // Below the header row, so the header's approvals chip and menus
                // are never under it.
                'absolute top-[52px] right-0 bottom-0 z-50 max-w-full border-l border-border bg-background p-2 pt-0',
          // Invisible (but alive) while a question waits.
          suspended && 'pointer-events-none invisible'
        )}
      >
        {!enlarged && !pip && (
          <ResizeHandle
            width={width}
            max={maxPanelWidth(0)}
            onPointerDown={side.onPointerDown}
            onKeyDown={side.onKeyDown}
            onDoubleClick={side.onDoubleClick}
          />
        )}
        <BrowserFrame
          handle={frame}
          label={t('common:webPreview.title')}
          className="flex-1"
          tabs={tabs.map((tab) => ({
            id: tab.id,
            title: tab.title || hostOf(tabUrl(tab)),
            loading: tab.loading,
          }))}
          activeId={activeId}
          canAdd={tabs.length < MAX_PREVIEW_TABS}
          address={url}
          canBack={(front?.index ?? 0) > 0}
          canForward={!!front && front.index < front.history.length - 1}
          loading={front?.loading}
          control={paused ? 'user' : driving ? 'flint' : 'none'}
          waiting={waiting}
          enlarged={enlarged}
          notice={notice}
          onSelectTab={(id) => preview().selectTab(id)}
          onCloseTab={(id) => (tabs.length === 1 ? close() : preview().closeTab(id))}
          onNewTab={() => preview().openTab()}
          onBack={() => preview().back()}
          onForward={() => preview().forward()}
          onReload={() => preview().reload()}
          onGo={(to) => (to === url ? preview().reload() : preview().navigate(to))}
          onTakeOver={() => void stopBrowserAgent().catch(() => {})}
          onHandBack={() => {
            preview().giveToFlint()
            void resumeBrowserAgent().catch(() => {})
          }}
          onEnlarge={enlarge}
          tools={url ? <PageMenu url={url} /> : null}
          bar={pip ? { onPointerDown: floating.onMoveDown, className: 'cursor-move' } : undefined}
          windowTools={
            <>
              {pip && (
                <WindowButton
                  label={t('common:webPreview.pipDrag')}
                  testId="pip-drag"
                  icon={<GripVertical className="size-4" aria-hidden />}
                  onPointerDown={floating.onMoveDown}
                  onKeyDown={floating.onMoveKey}
                  className="cursor-move"
                />
              )}
              {!enlarged && (
                <WindowButton
                  label={pip ? t('common:webPreview.dockSide') : t('common:webPreview.showAsPip')}
                  testId="wp-surface-toggle"
                  icon={
                    pip ? (
                      <PanelRight className="size-4" aria-hidden />
                    ) : (
                      <PictureInPicture2 className="size-4" aria-hidden />
                    )
                  }
                  onClick={() => preview().setSurface(pip ? 'side' : 'pip')}
                />
              )}
              <WindowButton
                label={t('common:webPreview.close')}
                testId="wp-close"
                icon={<X className="size-4" aria-hidden />}
                onClick={close}
              />
            </>
          }
        >
          {tabs.map((tab) => (
            <PreviewPage
              key={`${tab.id}:${tab.epoch}`}
              tab={tab}
              active={tab.id === activeId}
              suspended={suspended}
            />
          ))}
        </BrowserFrame>
        {pip &&
          EDGES.map(({ edge, cls }) => (
            <div
              key={edge}
              data-testid={`pip-resize-${edge}`}
              aria-hidden
              onPointerDown={floating.onResizeDown(edge)}
              className={cn('absolute z-10', cls)}
            />
          ))}
      </div>
    </>
  )
}

/** The page's name until it says one: where it is. */
function hostOf(url: string): string {
  try {
    return url && new URL(url).host
  } catch {
    return url
  }
}

function WindowButton({
  label,
  testId,
  icon,
  className,
  ...on
}: {
  label: string
  testId: string
  icon: React.ReactNode
} & React.ComponentProps<'button'>) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      data-testid={testId}
      className={cn('rounded-full', className)}
      {...on}
    >
      {icon}
    </Button>
  )
}

/** What can be done with the page beyond looking at it here. */
function PageMenu({ url }: { url: string }) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const coworkSessionId = useCoworkSessions((s) => s.currentId)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="rounded-full"
          data-testid="wp-more"
          aria-label={t('browser-agent:window.more')}
          title={t('browser-agent:window.more')}
        >
          <EllipsisVertical className="size-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="z-[80]">
        <DropdownMenuItem
          data-testid="wp-open-external"
          onSelect={() => void serviceHub.opener().openUrl(url)}
        >
          <Globe aria-hidden />
          {t('common:webPreview.openExternal')}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="wp-copy-url"
          onSelect={() =>
            void navigator.clipboard
              ?.writeText(url)
              .then(() => toast.success(t('common:webPreview.urlCopied')))
              .catch(() => toast.error(t('common:webPreview.copyFailed')))
          }
        >
          <Copy aria-hidden />
          {t('common:webPreview.copyUrl')}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="wp-pop-out"
          onSelect={() =>
            void serviceHub.window().createWebviewWindow({
              label: `web-preview-${Date.now()}`,
              url,
              title: 'Flint',
              incognito: true,
              width: 1024,
              height: 768,
              resizable: true,
            })
          }
        >
          <AppWindow aria-hidden />
          {t('common:webPreview.popOut')}
        </DropdownMenuItem>
        {isLocalAppUrl(url) && coworkSessionId && (
          // Hands the URL to the Cowork Preview's verifier, which runs it in a
          // separate, confined browser; this preview is left as it is.
          <DropdownMenuItem
            data-testid="wp-verify-in-browser"
            onSelect={() => {
              useBrowserVerify.getState().setDraftUrl(url)
              useCoworkView.getState().setRail(coworkSessionId, { kind: 'preview' })
            }}
          >
            <ScanEye aria-hidden />
            {t('common:browserVerify.title')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Publish the window's box (side panel width, floating window moves/resizes) so
 * the toaster can step around it. Measured when something that can move it
 * happens, one frame at a time, and written only when it changed; an idle pane
 * costs nothing.
 */
function usePublishedRect(pane: HTMLElement | null) {
  useEffect(() => {
    if (!pane) {
      useWebPreview.getState().setPaneRect(null)
      return
    }
    let frame = 0
    let last = ''
    const measure = () => {
      frame = 0
      const r = pane.getBoundingClientRect()
      const next = {
        left: Math.round(r.left),
        top: Math.round(r.top),
        right: Math.round(r.right),
        bottom: Math.round(r.bottom),
      }
      const key = `${next.left},${next.top},${next.right},${next.bottom}`
      if (key === last) return
      last = key
      useWebPreview.getState().setPaneRect(next)
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    // The pane resizing, or the layout around it (a sidebar opening, a
    // splitter dragged) resizing the window's content.
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(schedule)
    observer?.observe(pane)
    observer?.observe(document.body)
    window.addEventListener('resize', schedule)
    // A moved window or splitter is a pointer drag; ancestors scrolling or a
    // layout animation ending can shift the box without resizing it.
    document.addEventListener('pointermove', schedule, true)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('transitionend', schedule, true)
    document.addEventListener('animationend', schedule, true)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('pointermove', schedule, true)
      document.removeEventListener('scroll', schedule, true)
      document.removeEventListener('transitionend', schedule, true)
      document.removeEventListener('animationend', schedule, true)
      useWebPreview.getState().setPaneRect(null)
    }
  }, [pane])
}
