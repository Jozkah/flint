// What the phone shows ahead of the stored record: a reply being written
// (with the caret), messages on their way, answered approvals, the queue.
import { useState } from 'react'
import type { QueuedItem } from '@/lib/remote/protocol'
import { Prose } from './markdown'
import { AssistantHeader, ToolTimeline, UserBubble } from './messages'
import { I } from './icons'
import { retrySend } from '../state/app'
import { insertIntoComposer } from '../state/attachments'
import { dropPending, type LiveStream, type PendingSend, type Resolution } from '../state/live'
import { t } from '../i18n'

export function StreamingMessage({ s, model, timeline = true }: { s: LiveStream; model?: string; timeline?: boolean }) {
  const [thinking, setThinking] = useState(false)
  return (
    <div className="msg" data-testid="streaming-message" aria-live="polite" aria-busy={!s.done}>
      <AssistantHeader name={s.author ?? 'Flint'} model={model} />
      {s.reasoning && (
        <button type="button" className="stepcount" onClick={() => setThinking((v) => !v)} aria-expanded={thinking}>
          <I n="chev" size={13} style={thinking ? undefined : { transform: 'rotate(-90deg)' }} />
          {s.done || s.text ? t('live.thought') : t('live.thinking')}
        </button>
      )}
      {thinking && s.reasoning && <div className="prose muted" style={{ fontSize: 12.5 }}>{s.reasoning}</div>}
      {timeline && s.tools.length > 0 && <ToolTimeline steps={s.tools} />}
      <Prose text={s.text} streaming={!s.done} />
    </div>
  )
}

/** A reply that has nothing to show yet. */
export function ThinkingMessage() {
  return (
    <div className="msg" data-testid="chat-thinking" role="status">
      <AssistantHeader name="Flint" />
      <div className="muted" style={{ fontSize: 12.5 }}>{t('live.thinking')}</div>
    </div>
  )
}

const STATUS_WORD: Record<PendingSend['status'], string> = {
  sending: t('live.pending.sending'),
  waiting: t('live.pending.waiting'),
  sent: t('live.pending.sent'),
  queued: t('live.pending.queued'),
  steered: t('live.pending.steered'),
  failed: t('live.pending.failed'),
}

/** Back into the message box, to change it. */
function edit(p: PendingSend) {
  dropPending(p.clientId)
  insertIntoComposer(`${p.kind}:${p.id}`, p.text)
}

export function PendingBubble({ p }: { p: PendingSend }) {
  return (
    <div style={{ display: 'contents' }} data-testid="pending-send" data-status={p.status}>
      <UserBubble text={p.text} attachments={p.files} />
      <div className="pendst">
        {p.status === 'sending' && <I n="loader" size={11} spin />}
        {p.status === 'waiting' && <I n="clock" size={11} />}
        {p.status === 'failed' && <I n="alert" size={11} style={{ color: 'var(--destructive)' }} />}
        <span>{STATUS_WORD[p.status]}</span>
        {p.status === 'failed' && (
          <button type="button" className="btn sm ghost" onClick={() => void retrySend(p)}>
            {t('live.retry')}
          </button>
        )}
        {(p.status === 'failed' || p.status === 'waiting') && (
          <>
            {!p.files && (
              <button type="button" className="btn sm ghost" onClick={() => edit(p)}>
                {t('live.edit')}
              </button>
            )}
            <button type="button" className="btn sm ghost" onClick={() => dropPending(p.clientId)}>
              {t('live.discard')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

export function ResolvedLine({ r }: { r: Resolution }) {
  return (
    <div className="resolved" data-testid="approval-resolved">
      <I n={r.by === 'phone' ? 'check' : 'monitor'} size={14} style={{ color: r.by === 'phone' ? 'var(--success)' : undefined }} />
      {r.label}
    </div>
  )
}

/** Queued and steering messages, as the desktop's queue above the composer. */
export function QueueBar({ items }: { items: QueuedItem[] }) {
  if (!items.length) return null
  return (
    <div className="queue" data-testid="queue">
      {items.map((m) => (
        <div key={m.id} className="qm">
          <I n={m.steer ? 'steer' : 'clock'} />
          <span className="x">{m.from ? t('live.messageFrom', { from: m.from, text: m.text }) : m.text}</span>
          <small>{m.held ? t('live.held') : m.steer ? t('live.steering') : t('live.queued')}</small>
        </div>
      ))}
    </div>
  )
}
