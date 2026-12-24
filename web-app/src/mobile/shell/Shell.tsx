import { lazy, Suspense, useEffect, useRef, type ComponentType } from 'react'
import { FlintMark, Loading } from '../ui/bits'
import { respond } from '../ui/respond'
import { app, back, closeAll, closeSheet, go, useApp } from '../state/app'
import type { Route } from '../state/router'
import { LeftNav } from './LeftNav'
import { Lost } from './Lost'
import { IosTabBar } from './IosTabBar'
import { isIos } from '../platform'
import { backFallback, isTabRoot } from './iosTabs'
import { RightPanel } from './RightPanel'
import { SheetBody } from './sheets'
import Home from '../screens/Home'
import Chat from '../screens/Chat'
import Cowork from '../screens/Cowork'
import Room from '../screens/Room'
import { t } from '../i18n'

// Conversation screens are eager: opening a thread should never swap the
// whole viewport for a loading placeholder. Less frequently used screens can
// still load on demand to keep the initial phone bundle modest.
const Rooms = lazy(() => import('../screens/Rooms'))
const Campaigns = lazy(() => import('../screens/Campaigns'))
const Campaign = lazy(() => import('../screens/Campaign'))
const Overview = lazy(() => import('../screens/Overview'))
const Library = lazy(() => import('../screens/Library'))
const Studio = lazy(() => import('../screens/Studio'))
const Archive = lazy(() => import('../screens/Archive'))
const Models = lazy(() => import('../screens/Models'))
const HuggingFace = lazy(() => import('../screens/HuggingFace'))
const Tools = lazy(() => import('../screens/Tools'))
const System = lazy(() => import('../screens/System'))
const Notifications = lazy(() => import('../screens/Notifications'))
const Settings = lazy(() => import('../screens/Settings'))
const SettingsSub = lazy(() => import('../screens/SettingsSub'))

// Each conversation gets its own subtree so a composer draft, a private Room
// recipient or a Chat's paging state can never leak into the next route.
const routeKey = (r: Route) => ('id' in r ? `${r.name}:${r.id}` : 'sub' in r ? `sub:${r.sub}` : r.name)

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'home':
      return <Home />
    case 'chat':
      return <Chat id={route.id} />
    case 'cowork':
      return <Cowork id={route.id} />
    case 'room':
      return <Room id={route.id} />
    case 'campaign':
      return <Campaign id={route.id} />
    case 'settings-sub':
      return <SettingsSub sub={route.sub} />
    case 'remote':
      return <SettingsSub sub="remote" />
    default: {
      const map: Record<string, ComponentType> = {
        rooms: Rooms,
        campaigns: Campaigns,
        overview: Overview,
        library: Library,
        studio: Studio,
        archive: Archive,
        models: Models,
        hf: HuggingFace,
        tools: Tools,
        system: System,
        notifications: Notifications,
        settings: Settings,
      }
      const Cmp = map[route.name] ?? Home
      return <Cmp />
    }
  }
}

/** Opens a drawer with a swipe in from the screen edge, closes it with a
 * swipe back (the design's gestures). */
function useEdgeSwipe(ref: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let sx: number | null = null
    let sy = 0
    const start = (e: TouchEvent) => {
      sx = e.touches[0].clientX
      sy = e.touches[0].clientY
    }
    const end = (e: TouchEvent) => {
      if (sx === null) return
      const dx = e.changedTouches[0].clientX - sx
      const dy = Math.abs(e.changedTouches[0].clientY - sy)
      const w = el.clientWidth
      const { drawer, sheet, route } = app.get()
      const hasPanel = route.name === 'chat' || route.name === 'cowork' || route.name === 'room'
      if (dy < 50 && !sheet) {
        if (isIos() && !drawer && dx > 70 && sx < 30 && !isTabRoot(route)) back(backFallback(route))
        else if (dx > 70 && sx < 30 && !drawer) app.set({ drawer: 'left' })
        else if (dx < -70 && sx > w - 30 && !drawer && hasPanel) app.set({ drawer: 'right' })
        else if (dx < -70 && drawer === 'left') closeAll()
        else if (dx > 70 && drawer === 'right') closeAll()
      }
      sx = null
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchend', end, { passive: true })
    return () => {
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchend', end)
    }
  }, [ref])
}

function Push() {
  const push = useApp((s) => s.push)
  return (
    <div
      className={`push${push ? ' on' : ''}`}
      role="status"
      aria-live="polite"
      onClick={() => {
        if (!push) return
        app.set({ push: null })
        if (push.route) go(push.route)
      }}
    >
      {push && (
        <>
          <FlintMark />
          <span className="tx">
            <b>
              {push.title}
              <span>{t('shell.now')}</span>
            </b>
            {push.body}
            {push.requestId && (
              <span className="pa">
                <button
                  type="button"
                  className="btn sm dan"
                  onClick={(e) => {
                    e.stopPropagation()
                    app.set({ push: null })
                    if (push.requestId) void respond({ requestId: push.requestId, threadId: push.route && 'id' in push.route ? String(push.route.id) : '' }, 'deny')
                  }}
                >
                  {t('common.deny')}
                </button>
                <button
                  type="button"
                  className="btn sm pri"
                  onClick={(e) => {
                    e.stopPropagation()
                    app.set({ push: null })
                    if (push.requestId) void respond({ requestId: push.requestId, threadId: push.route && 'id' in push.route ? String(push.route.id) : '' }, 'allow')
                  }}
                >
                  {t('common.allowOnce')}
                </button>
              </span>
            )}
          </span>
        </>
      )}
    </div>
  )
}

function Toast() {
  const toast = useApp((s) => s.toast)
  return (
    <div className={`toast${toast ? ' on' : ''}`} role="status" aria-live="polite" data-testid="toast">
      {toast?.text}
    </div>
  )
}

export function Shell() {
  const route = useApp((s) => s.route)
  const drawer = useApp((s) => s.drawer)
  const sheet = useApp((s) => s.sheet)
  const ref = useRef<HTMLDivElement>(null)
  useEdgeSwipe(ref)
  const ios = isIos()

  // Large titles collapse into the bar once the page scrolls.
  useEffect(() => {
    if (!ios) return
    const el = ref.current
    const views = el?.querySelector('#views')
    if (!el || !views) return
    const onScroll = (e: Event) => {
      const t = e.target as HTMLElement
      if (t.classList?.contains('scroll')) views.toggleAttribute('data-scrolled', t.scrollTop > 28)
    }
    el.addEventListener('scroll', onScroll, true)
    return () => el.removeEventListener('scroll', onScroll, true)
  }, [ios])
  useEffect(() => {
    document.querySelector('#views')?.removeAttribute('data-scrolled')
  }, [route])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAll()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="app" ref={ref}>
      <div id="views">
        <Lost />
        <Suspense fallback={<Loading />}>
          <section className="view" key={routeKey(route)}>
            <Screen route={route} />
          </section>
        </Suspense>
      </div>
      {ios && <IosTabBar />}
      <div className={`scrim${drawer ? ' on' : ''}`} onClick={closeAll} aria-hidden="true" />
      <nav className={`drawer l${drawer === 'left' ? ' open' : ''}`} aria-label={t('shell.navigation')} aria-hidden={drawer !== 'left'} inert={drawer !== 'left'}>
        <LeftNav />
      </nav>
      <aside className={`drawer r${drawer === 'right' ? ' open' : ''}`} aria-label={t('shell.panel')} aria-hidden={drawer !== 'right'} inert={drawer !== 'right'}>
        {drawer === 'right' && (
          <Suspense fallback={null}>
            <RightPanel />
          </Suspense>
        )}
      </aside>
      <div className={`scrim${sheet ? ' on' : ''}`} style={{ zIndex: 40 }} onClick={closeSheet} aria-hidden="true" />
      <div className={`sheet${sheet ? ' open' : ''}`} role="dialog" aria-modal="true" aria-hidden={!sheet} inert={!sheet}>
        {sheet && <SheetBody key={sheet.name + JSON.stringify(sheet.props ?? {})} name={sheet.name} props={sheet.props ?? {}} />}
      </div>
      <Push />
      <Toast />
    </div>
  )
}
