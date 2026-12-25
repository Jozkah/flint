import { useMemo } from 'react'
import { Link, useLocation, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Menu } from 'lucide-react'
import { Icon, type IconName } from '@/components/ui/icon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { activityText, useUsageStats, type ActivityKind } from '@/stores/usage-stats-store'
import { useShellNav } from '@/components/shell/nav-kit'
import { useHeaderSlot } from '@/components/shell/HeaderSlot'
import { HeaderLiveChips } from '@/components/shell/HeaderLiveChips'
import { useLeaveGuard } from '@/hooks/useLeaveGuard'
import { crumbForPath } from '@/lib/breadcrumb'
import { leaveSettings } from '@/lib/settingsReturn'
import { route } from '@/constants/routes'
import { useTheme } from '@/hooks/useTheme'
import { switchTheme } from '@/lib/themeTransition'
import { useThreads } from '@/hooks/useThreads'
import { useThreadManagement } from '@/hooks/useThreadManagement'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useRoomsState } from '@/containers/rooms/roomsBindings'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useSplitViewOpen } from '@/hooks/useSplitPaneTitle'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { useHeldMailSummary } from '@/hooks/useHeldMail'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { getProviderTitle, cn } from '@/lib/utils'
import { useTitlebarLayout } from '@/stores/titlebar-layout-store'
import {
  appDrawnButtonCounts,
  detectMacOverlay,
  detectWindowChrome,
  headerDragsWindow,
  resolveHeaderInset,
} from '@/lib/titlebar'

const iconBtn =
  'hit-box relative grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-secondary-foreground transition-[background-color,color,transform] duration-150 ease-expo outline-hidden hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96] data-[state=open]:bg-accent [&>svg]:size-4'

/** Pages under Settings that show no section list on a phone. */
const SECTIONLESS = [route.settings.model_providers, route.settings.mcp_servers]

/** On a phone the header's buttons are round and 44px, one at each side. */
const phoneBtn =
  'max-sm:size-11 max-sm:rounded-full max-sm:bg-secondary max-sm:text-foreground max-sm:shadow-[inset_0_0_0_0.8px_var(--border)] max-sm:[&>svg]:size-[18px]'

function useCurrentName(crumb: ReturnType<typeof crumbForPath>) {
  const thread = useThreads((s) =>
    crumb.dynamic === 'thread' && crumb.param ? s.threads[crumb.param] : undefined
  )
  const folders = useThreadManagement((s) => s.folders)
  const providers = useModelProvider((s) => s.providers)
  const { summaries } = useRoomsState()
  const sessionTitle = useCoworkSessions((s) =>
    crumb.dynamic === 'session'
      ? s.sessions.find((x) => x.id === s.currentId)?.title
      : undefined
  )
  if (crumb.dynamic === 'session') return sessionTitle
  if (crumb.dynamic === 'thread') return thread?.title
  if (crumb.dynamic === 'room')
    return summaries.find((r) => r.id === crumb.param)?.title
  if (crumb.dynamic === 'project')
    return folders.find((f) => f.id === crumb.param)?.name
  if (crumb.dynamic === 'provider') {
    const p = providers.find((x) => x.provider === crumb.param)
    return p ? getProviderTitle(p.provider) : crumb.param
  }
  return undefined
}

const NOTIF_ICON: Partial<Record<ActivityKind, IconName>> = {
  'tool-approved': 'feed-ticket',
  'tool-denied': 'feed-alert',
  'tool-failed': 'feed-alert',
  'model-loaded': 'feed-star',
  'model-unloaded': 'feed-star',
  'model-swapped': 'feed-repeat',
  compaction: 'feed-book',
  'run-finished': 'feed-ticket',
  knowledge: 'feed-book',
  warning: 'feed-alert',
}

/** One notification: the design's feed icon, a title and a detail line. */
function NotifRow({
  icon,
  title,
  detail,
  onSelect,
}: {
  icon: IconName
  title: string
  detail?: string
  onSelect?: () => void
}) {
  return (
    <DropdownMenuItem onSelect={onSelect} className="items-start gap-2.5 p-2">
      <Icon name={icon} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <b className="text-[length:calc(var(--ui-font-base)*0.8125)] font-medium text-foreground">{title}</b>
        {detail && <small className="truncate text-xs text-muted-foreground">{detail}</small>}
      </span>
    </DropdownMenuItem>
  )
}

/**
 * What a phone's one header menu always offers: the theme and Settings, which
 * have buttons of their own on wider windows.
 */
export function HeaderMenuItems() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const isDark = useTheme((s) => s.isDark)
  const setTheme = useTheme((s) => s.setTheme)
  return (
    <>
      <DropdownMenuItem onSelect={() => void setTheme(isDark ? 'light' : 'dark')}>
        <Icon name={isDark ? 'x-sun' : 'x-moon'} />
        <span>{isDark ? t('common:shell.lightMode') : t('common:shell.darkMode')}</span>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => navigate({ to: route.settings.general })}>
        <Icon name="hd-settings" />
        <span>{t('common:settings')}</span>
      </DropdownMenuItem>
    </>
  )
}

/**
 * The 52px header above every page: sidebar toggle, "Section / Page", the
 * page's own controls (portalled in by HeaderPage), live-work chips and the
 * theme, activity and settings buttons. Where Flint draws its own window
 * chrome the empty header drags the window, and it keeps clear of the window
 * controls.
 */
export function TopHeader() {
  useLeaveGuard()
  const { t } = useTranslation()
  const { pathname } = useLocation()
  const { open, toggle, isMobile, setOpenMobile } = useShellNav()
  const headerSlot = useHeaderSlot()
  const menuOwners = headerSlot?.menuOwners ?? 0
  const crumb = crumbForPath(pathname)
  const routeName = useCurrentName(crumb)
  // In split view every pane has its own header with its title, so the
  // breadcrumb names only the section.
  const splitOpen = useSplitViewOpen()
  const hideCurrent =
    splitOpen &&
    (crumb.dynamic === 'session' ||
      crumb.dynamic === 'thread' ||
      crumb.dynamic === 'room')
  const current = crumb.currentKey
    ? t(crumb.currentKey)
    : routeName ||
      (crumb.dynamic === 'room'
        ? t('common:appRail.rooms')
        : crumb.dynamic === 'thread'
          ? t('common:newThread')
          : crumb.dynamic === 'session'
            ? t('common:newSession')
          : (crumb.param ?? ''))

  const isDark = useTheme((s) => s.isDark)
  const setTheme = useTheme((s) => s.setTheme)
  const runs = useCoworkRun((s) => Object.keys(s.runs ?? {}).length)
  const approvals = useToolApprovalRequests((s) => Object.keys(s.pending ?? {}).length)
  // Mail from other sessions that waits for the user (wake-ups off, chain
  // limit): announced here as well as on the session's row.
  const heldMail = useHeldMailSummary()
  // What a phone's first button goes back from, if anything.
  const subview =
    headerSlot?.subview ??
    (pathname.startsWith('/settings')
      ? {
          // Settings pages name themselves in the section list under the
          // header; Models and Tools have no list there.
          title: SECTIONLESS.some((p) => pathname.startsWith(p))
            ? current
            : t('common:settings'),
          onBack: leaveSettings,
        }
      : null)
  const attention = approvals > 0 || heldMail.length > 0 || runs > 0
  const navigate = useNavigate()
  const activity = useUsageStats((s) => s.activity)
  const recent = activity.slice(0, 4)

  const layoutLeft = useTitlebarLayout((s) => s.layout.left.length)
  const layoutRight = useTitlebarLayout((s) => s.layout.right.length)
  const macOverlay = useMemo(() => detectMacOverlay(), [])
  const chrome = useMemo(() => detectWindowChrome({ macOverlay }), [macOverlay])
  const buttons = appDrawnButtonCounts(chrome, { left: layoutLeft, right: layoutRight })
  const inset = resolveHeaderInset({
    macOverlay,
    sidebarOpen: open && !isMobile,
    leftButtonCount: buttons.left,
    rightButtonCount: buttons.right,
  })
  const drags = headerDragsWindow(chrome)
  const dragRegion = drags ? { 'data-tauri-drag-region': true } : {}

  return (
    <header
      {...dragRegion}
      data-testid="context-bar"
      className={cn(
        '@container/bar flex h-[52px] w-full shrink-0 items-center gap-3 px-3 max-sm:h-15 max-sm:gap-2 max-sm:px-0',
        inset.macLeftPad && 'pl-24'
      )}
      style={{
        ...(inset.leftPx ? { paddingLeft: inset.leftPx } : {}),
        ...(inset.rightPx ? { paddingRight: inset.rightPx } : {}),
      }}
    >
      {subview && (
        <button
          type="button"
          className={cn(iconBtn, phoneBtn, 'sm:hidden')}
          onClick={subview.onBack}
          aria-label={t('common:back')}
          data-testid="header-back"
        >
          <ArrowLeft />
        </button>
      )}
      {isMobile ? (
        <button
          type="button"
          className={cn(iconBtn, 'pointer-coarse:size-11', phoneBtn, subview && 'max-sm:hidden')}
          onClick={() => setOpenMobile(true)}
          aria-label={t('common:shell.openNavigation')}
          data-testid="open-navigation"
        >
          <Menu />
        </button>
      ) : (
        !open && (
          <button
            type="button"
            className={iconBtn}
            onClick={toggle}
            aria-label={t('common:shell.expandSidebar')}
            title={t('common:shell.expandSidebar')}
          >
            <Icon name="sidebar-right" className="rotate-180" />
          </button>
        )
      )}

      {/* The title takes what the page's own controls leave, and truncates. */}
      <nav
        aria-label={t('common:shell.breadcrumb')}
        className="flex min-w-0 flex-[0_1_auto] items-center gap-2 text-sm leading-none max-sm:flex-1 max-sm:justify-center"
        {...dragRegion}
      >
        <Link
          to={crumb.parentTo}
          className="group/bc touch-target relative flex shrink-0 items-center gap-2 rounded-md max-sm:hidden text-muted-foreground transition-colors outline-hidden hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <Icon name="hd-dashboard" />
          <span className="hidden sm:inline">{t(crumb.parentKey)}</span>
        </Link>
        {subview && (
          <span className="min-w-0 truncate text-base leading-tight font-medium text-foreground sm:hidden">
            {subview.title}
          </span>
        )}
        {!hideCurrent && (
          <>
            <span aria-hidden className="text-subtle-foreground max-sm:hidden">/</span>
            <span
              aria-current="page"
              data-testid="breadcrumb-current"
              className={cn(
                'min-w-0 truncate font-medium text-foreground max-sm:text-base max-sm:leading-tight',
                subview && 'max-sm:hidden'
              )}
              title={current}
            >
              {current}
            </span>
          </>
        )}
      </nav>

      <div
        ref={headerSlot?.setSlot}
        {...dragRegion}
        data-testid="header-slot"
        // Never narrower than the controls in it, so a long title truncates
        // instead of pushing them out of sight or under the header's own
        // buttons (U06). It must not be a size container itself: that would
        // make its contents count for nothing here. Controls that compact
        // themselves ask the header (`@container/bar`).
        className="flex h-full min-w-min flex-[1_1_0%] flex-wrap items-center gap-x-2 overflow-hidden pl-0.5 [align-content:safe_center] max-sm:flex-none max-sm:pl-0 max-sm:empty:hidden"
        // A page's menu is the last thing in a phone's header, like the
        // header's own.
        style={menuOwners > 0 ? { order: 1 } : undefined}
      />

      <div className="flex shrink-0 items-center gap-1.5 max-sm:gap-2">
        <HeaderLiveChips />
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={cn(iconBtn, 'max-sm:hidden')}
              onClick={(e) => switchTheme(e.currentTarget, isDark ? 'light' : 'dark', setTheme)}
              aria-label={isDark ? t('common:shell.lightMode') : t('common:shell.darkMode')}
              data-testid="header-theme"
            >
              <Icon name={isDark ? 'x-sun' : 'x-moon'} />
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {isDark ? t('common:shell.lightMode') : t('common:shell.darkMode')}
          </TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    iconBtn,
                    'group/bell relative',
                    phoneBtn,
                    // On a phone the bell shows up when something waits or runs.
                    !attention && 'max-sm:hidden'
                  )}
                  aria-label={t('common:shell.notifications')}
                  data-testid="header-activity"
                >
                  <span className="inline-flex origin-top group-hover/bell:[animation:ring_.6s_ease]">
                    <Icon name="bell" />
                  </span>
                  {attention && (
                    <span
                      aria-hidden
                      data-testid="header-activity-dot"
                      className={cn(
                        'absolute top-1 right-1 size-1.5 rounded-full max-sm:top-2.5 max-sm:right-2.5 max-sm:size-2',
                        approvals > 0 || heldMail.length > 0 ? 'bg-warning' : 'bg-info'
                      )}
                    />
                  )}
                </button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{t('common:shell.notifications')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-80">
            <DropdownMenuLabel>{t('common:shell.notifications')}</DropdownMenuLabel>
            {approvals === 0 && heldMail.length === 0 && runs === 0 && recent.length === 0 ? (
              <p className="px-2 py-3 text-xs text-muted-foreground">
                {t('common:shell.nothingNeedsYou')}
              </p>
            ) : (
              <>
                {approvals > 0 && (
                  <NotifRow icon="feed-alert" title={t('common:shell.approvalWaiting')} detail={t('common:shell.approvals', { count: approvals })} />
                )}
                {heldMail.map((h) => (
                  <NotifRow
                    key={`mail-${h.sessionId}`}
                    icon="feed-alert"
                    title={t('messaging:waitingNotice', { name: h.from })}
                    detail={t('messaging:waitingIn', {
                      count: h.count,
                      session:
                        useCoworkSessions
                          .getState()
                          .sessions.find((s) => s.id === h.sessionId)?.title ?? '',
                    })}
                    onSelect={() => {
                      useCoworkSessions.getState().selectSession(h.sessionId)
                      void navigate({ to: route.cowork })
                    }}
                  />
                ))}
                {runs > 0 && (
                  <NotifRow icon="feed-ticket" title={t('common:shell.runsTitle')} detail={t('common:shell.runs', { count: runs })} onSelect={() => navigate({ to: route.cowork })} />
                )}
                {recent.map((a) => (
                  <NotifRow key={a.id} icon={NOTIF_ICON[a.kind] ?? 'feed-star'} {...activityText(a, t)} onSelect={() => navigate({ to: route.overview })} />
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <Link
              to={route.settings.general}
              className={cn(iconBtn, 'group/set max-sm:hidden')}
              aria-label={t('common:settings')}
            >
              <span className="inline-flex transition-transform duration-500 ease-expo group-hover/set:rotate-90">
                <Icon name="hd-settings" />
              </span>
            </Link>
          </TooltipTrigger>
          <TooltipContent>{t('common:settings')}</TooltipContent>
        </Tooltip>
        {/* Phones: theme and settings share one overflow menu, or the page's
            own when it has one. */}
        {menuOwners === 0 && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(iconBtn, phoneBtn, 'sm:hidden')}
              aria-label={t('common:more')}
              data-testid="header-more"
            >
              <Icon name="more" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <HeaderMenuItems />
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
    </header>
  )
}
