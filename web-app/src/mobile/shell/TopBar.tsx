import type { ReactNode } from 'react'
import { D } from '../ui/bits'
import { I } from '../ui/icons'
import { back, closeDrawer, go, openDrawer, openSheet, useApp } from '../state/app'
import { useLayout } from '../state/layout'
import { useRpc } from '../state/rpc'
import { routeFor } from '../state/sessions'
import { isIos } from '../platform'
import { backFallback, isTabRoot } from './iosTabs'
import { t } from '../i18n'

/** Runs in flight and approvals waiting, from the computer's status. */
export function LiveChips() {
  const { data } = useRpc('status', {})
  const runs = data?.runs.length ?? 0
  const approvals = data?.approvalsWaiting ?? 0
  const questions = data?.questionsWaiting ?? 0
  const list = useRpc('approvals.list', {}, approvals > 0)
  const asks = useRpc('asks.list', {}, questions > 0)
  const sessions = useRpc('sessions.list', {}, approvals > 0).data?.sessions ?? []
  const first = list.data?.approvals[0]
  const firstAsk = asks.data?.asks[0]
  return (
    <>
      {runs > 0 && (
        <button
          type="button"
          className="runpill"
          onClick={() => openSheet('runs')}
          aria-label={t('topbar.running', { count: runs })}
          data-testid="runs-pill"
        >
          <I n="loader" spin="slow" />
          <span>{runs}</span>
        </button>
      )}
      {approvals > 0 && (
        <button
          type="button"
          className="apill"
          onClick={() => (first ? go(routeFor(first.threadId, sessions)) : go({ name: 'notifications' }))}
          aria-label={t('topbar.approvals', { count: approvals })}
          data-testid="approvals-pill"
        >
          <I n="shield" />
          <span>{approvals}</span>
        </button>
      )}
      {questions > 0 && (
        <button
          type="button"
          className="apill"
          onClick={() => (firstAsk ? go({ name: 'cowork', id: firstAsk.threadId }) : go({ name: 'notifications' }))}
          aria-label={t('topbar.questions', { count: questions })}
          data-testid="questions-pill"
        >
          <I n="hand" />
          <span>{questions}</span>
        </button>
      )}
    </>
  )
}

function Bell() {
  const unread = useApp((s) => s.notices.some((n) => n.unread))
  return (
    <button type="button" className="ib" onClick={() => go({ name: 'notifications' })} aria-label={t('notifications.title')}>
      <D n="bell" size={18} />
      {unread && <span className="dotb" />}
    </button>
  )
}

export function SidebarButton() {
  const route = useApp((s) => s.route)
  const wide = useLayout() !== 'phone'
  const navHidden = useApp((s) => s.navHidden)
  // The sidebar is there already.
  if (wide && !navHidden) return null
  // iOS: pushed screens get a back chevron; tab roots keep the sessions drawer.
  if (!wide && isIos() && !isTabRoot(route)) {
    return (
      <button type="button" className="ib ios-back" onClick={() => back(backFallback(route))} aria-label={t('topbar.back')}>
        <I n="chevl" size={22} />
      </button>
    )
  }
  return (
    <button type="button" className="ib" onClick={() => openDrawer('left')} aria-label={t('topbar.openNav')}>
      <D n="sidebar-right" size={18} style={{ transform: 'rotate(180deg)' }} />
    </button>
  )
}

export function PanelButton() {
  const open = useApp((s) => s.drawer === 'right')
  return (
    <button
      type="button"
      className="ib"
      onClick={() => (open ? closeDrawer('right') : openDrawer('right'))}
      aria-label={t('topbar.openPanel')}
      aria-expanded={open}
    >
      <D n="sidebar-right" size={18} />
    </button>
  )
}

/** The main screens' bar: sidebar, crumb and title, live chips, bell. */
export function TopMain({ crumb, title, extra }: { crumb: ReactNode; title: ReactNode; extra?: ReactNode }) {
  return (
    <div className="top">
      <SidebarButton />
      <div className="crumb">
        <small>{crumb}</small>
        <b>{title}</b>
      </div>
      {extra}
      <LiveChips />
      <Bell />
    </div>
  )
}

/** A conversation's bar: sidebar, crumb and title, ⋯ menu, panel. */
export function TopThread({
  crumb,
  title,
  menu,
  panel = true,
}: {
  crumb: ReactNode
  title: ReactNode
  menu?: () => void
  panel?: boolean
}) {
  return (
    <div className="top">
      <SidebarButton />
      <div className="crumb">
        <small style={{ display: 'flex', gap: 5, alignItems: 'center' }}>{crumb}</small>
        <b>{title}</b>
      </div>
      {menu && (
        <button type="button" className="ib" onClick={menu} aria-label={t('topbar.more')}>
          <I n="more" />
        </button>
      )}
      {panel && <PanelButton />}
    </div>
  )
}

/** A pushed page's bar: back, title, an optional action. */
export function TopBack({ crumb, title, action }: { crumb?: ReactNode; title: ReactNode; action?: ReactNode }) {
  return (
    <div className="top">
      <button type="button" className="ib" onClick={() => back()} aria-label={t('topbar.back')}>
        <I n="back" />
      </button>
      <div className="crumb">
        {crumb && <small>{crumb}</small>}
        <b>{title}</b>
      </div>
      {action}
    </div>
  )
}
