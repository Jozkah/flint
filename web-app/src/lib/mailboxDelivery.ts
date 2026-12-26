/**
 * Moves mailbox envelopes into Cowork sessions (docs/SESSION_MESSAGING.md,
 * "Delivery"), and keeps the backend's delivery state in step with what
 * actually reached the model.
 *
 * Lifecycle of one envelope, as implemented here:
 *
 * - **Running recipient.** `mailbox_take_for_delivery` (queued -> delivered)
 *   and the envelope enters the session's queue ready. The runner drains the
 *   queue only at its safe boundaries.
 * - **Idle recipient.** `mailbox_pending` (no state change) and the envelope
 *   enters the queue held, shown as "Message from <name>". It is sent only
 *   when the user releases it, or when Automatic wake-ups is on and the
 *   session is the one in view.
 * - **Released** (held -> ready, by the user or a wake-up):
 *   `mailbox_take_for_delivery`.
 * - **Drained** (a ready message leaves the queue: the runner took it, or the
 *   route sent it as the next request): `mailbox_mark_read`. The model has it
 *   in context, so it must not come back on the next startup sweep.
 * - **Dismissed**: the card removes it and marks it read.
 * - **A run ends** with mail still ready: the mail is held again, so the end
 *   of a run never becomes a run the user did not start. Wake-ups may then
 *   release it again, subject to the loop guard.
 *
 * Nothing here reads or writes approvals, grants or policy.
 */
import { useSplitConversation } from '@/hooks/useSplitConversation'
import { useHostedSessions } from '@/lib/coworkHosting'
import {
  sessionMailbox,
  wrapForModel,
  queueIdFor,
  type MailEnvelope,
  type MailboxUpdatedPayload,
  type SessionMailbox,
} from '@/lib/sessionMailbox'
import {
  useMessageQueue,
  type QueuedAttachments,
  type QueuedMessage,
  type QueuedMessageSender,
} from '@/stores/message-queue-store'
import type { AgentMessageAttribution } from '@/types/coworkSession'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useSessionMessaging } from '@/hooks/useSessionMessaging'

type DeliveryMailbox = Pick<
  SessionMailbox,
  'takeForDelivery' | 'pending' | 'markRead'
>

type ClaimMailbox = Pick<SessionMailbox, 'claim'>

type QueueState = { queues: Record<string, QueuedMessage[]> }

/**
 * Mail ids being claimed by a drain right now. The queue subscriber's own
 * mark-read skips them: marking read first would make the claim see them as
 * already consumed and drop them.
 */
const claiming = new Set<string>()

/**
 * Mail ids already claimed by a drain whose message was put back in its
 * session's queue unsent (see `drainIdleSession`). The backend now reports
 * them read, so claiming them again would drop them; the next drain takes
 * them as claimed instead.
 */
const preclaimed = new Set<string>()

/** Ids an in-memory dedupe set keeps; the oldest are forgotten past this. */
const MAX_REMEMBERED_IDS = 5000

/** Add to an insertion-ordered set, forgetting the oldest entries past the cap. */
function rememberBounded(set: Set<string>, id: string): void {
  set.delete(id)
  set.add(id)
  while (set.size > MAX_REMEMBERED_IDS) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * Take messages out of a session's queue at a drain boundary and keep only
 * what may reach the model.
 *
 * `take` removes the messages (e.g. `takeReady`, `dequeueReady`). Mailbox
 * messages among them are claimed in the backend (`mailbox_claim`, which marks
 * them read under the mailbox lock); one the backend reports as already read
 * was consumed by the agent's own `read_messages` / `wait_for_reply` and is
 * dropped, so the same reply never enters the conversation twice. Typed input
 * passes through untouched. If the claim itself fails, the messages are
 * delivered as before rather than lost.
 */
export async function takeClaimed(
  sid: string,
  take: () => QueuedMessage[],
  mailbox: ClaimMailbox = sessionMailbox
): Promise<QueuedMessage[]> {
  const readyMail = queueOf(sid).flatMap((m) =>
    !m.held && m.from ? [m.from.messageId] : []
  )
  for (const id of readyMail) claiming.add(id)
  let taken: QueuedMessage[]
  try {
    taken = take()
  } catch (e) {
    for (const id of readyMail) claiming.delete(id)
    throw e
  }
  const takenMail = new Set(
    taken.flatMap((m) => (m.from ? [m.from.messageId] : []))
  )
  for (const id of readyMail) if (!takenMail.has(id)) claiming.delete(id)
  if (takenMail.size === 0) return taken

  const already = [...takenMail].filter((id) => preclaimed.has(id))
  for (const id of already) preclaimed.delete(id)
  const toClaim = [...takenMail].filter((id) => !already.includes(id))
  let claimed: Set<string>
  try {
    claimed = new Set(
      toClaim.length > 0 ? await mailbox.claim(sid, toClaim) : []
    )
  } catch (e) {
    console.warn('[mailbox] claim failed; delivering anyway:', e)
    claimed = new Set(toClaim)
  } finally {
    for (const id of takenMail) claiming.delete(id)
  }
  for (const id of already) claimed.add(id)
  return taken.filter((m) => !m.from || claimed.has(m.from.messageId))
}

/**
 * Whether a running session has input its runner should yield to between tool
 * calls: something the user chose to steer with, or ready mail the agent has
 * not already read itself.
 *
 * Mail `read_messages` / `wait_for_reply` consumed stays in the queue until
 * the next drain drops it (see `takeClaimed`), so counting it would skip the
 * rest of a tool batch for input that will never be delivered. The backend's
 * unread list is read-only, so asking it changes nothing. If it cannot be read,
 * the mail counts, which only costs a skipped call the runner reports.
 */
export async function hasLiveSteering(
  sid: string,
  mailbox: Pick<SessionMailbox, 'pending'> = sessionMailbox
): Promise<boolean> {
  const ready = queueOf(sid).filter(
    (m) => !m.held && (m.steer === true || !!m.from)
  )
  if (ready.some((m) => !m.from)) return true
  if (ready.length === 0) return false
  try {
    const unread = new Set((await mailbox.pending(sid)).map((e) => e.id))
    return ready.some((m) => m.from && unread.has(m.from.messageId))
  } catch {
    return true
  }
}

/**
 * The idle path's `dequeueReady`, claimed: the first ready message that may
 * still be sent, skipping mailbox messages a tool already consumed.
 */
export async function dequeueClaimedReady(
  sid: string,
  mailbox: ClaimMailbox = sessionMailbox
): Promise<QueuedMessage | undefined> {
  for (;;) {
    let dequeued = false
    const [next] = await takeClaimed(
      sid,
      () => {
        const m = useMessageQueue.getState().dequeueReady(sid)
        dequeued = Boolean(m)
        return m ? [m] : []
      },
      mailbox
    )
    if (next) return next
    if (!dequeued) return undefined
  }
}

/**
 * The idle drain for the session in view: take its next ready message and
 * send it with `run`, which always sends into the session currently in view.
 *
 * The claim is a backend round trip, and the user can switch sessions while
 * it is in flight. A message drained from `sid` belongs to `sid` and is never
 * sent into another session (#211): if `sid` is no longer in view when the
 * claim answers, the message goes back to the front of its own queue, still
 * ready and recorded as claimed, and is sent when `sid` is next in view.
 */
/**
 * A session is in view when it is the current Cowork session or is open in a
 * split-view pane. One whose page the campaign host has mounted counts as well:
 * that page is its own, so what is sent goes nowhere else.
 */
export function isSessionInView(sid: string): boolean {
  if (useCoworkSessions.getState().currentId === sid) return true
  if (useHostedSessions.getState().hidden[sid]) return true
  return useSplitConversation
    .getState()
    .panes.some((p) => p.kind === 'cowork' && p.refId === sid)
}

export async function drainIdleSession(
  sid: string,
  /**
   * `attachments`: a phone's message queued with them, to send with it.
   * `refused`: to be called when no run took the message after all. It goes
   * back to its place then: behind a run that began meanwhile, else held for
   * the user, since asking again would be refused again.
   */
  run: (
    text: string,
    from: QueuedMessageSender | undefined,
    attachments: QueuedAttachments | undefined,
    refused: () => void
  ) => void,
  mailbox: ClaimMailbox = sessionMailbox,
  /** `run` sends into what its page shows, which can be another session by then. */
  shows: () => boolean = () => true
): Promise<void> {
  const next = await dequeueClaimedReady(sid, mailbox)
  if (!next) return
  const putBack = (message: QueuedMessage) => {
    if (message.from) rememberBounded(preclaimed, message.from.messageId)
    useMessageQueue.setState((state) => ({
      queues: { ...state.queues, [sid]: [message, ...(state.queues[sid] ?? [])] },
    }))
  }
  if (!shows() || !isSessionInView(sid)) return putBack(next)
  run(next.text, next.from, next.attachments, () =>
    putBack(isRunning(sid) ? next : { ...next, held: true })
  )
}

/** The sender fields a transcript row carries, from a queued message's sender. */
export function agentAttribution(from: QueuedMessageSender): AgentMessageAttribution {
  return {
    sessionId: from.sessionId,
    displayName: from.displayName,
    messageId: from.messageId,
    replyTo: from.replyTo ?? null,
  }
}

export function envelopeToQueued(
  envelope: MailEnvelope,
  held: boolean
): QueuedMessage {
  return {
    id: queueIdFor(envelope.id),
    text: wrapForModel(envelope),
    createdAt: envelope.createdAt,
    held,
    from: {
      sessionId: envelope.from.sessionId,
      displayName: envelope.from.displayName,
      messageId: envelope.id,
      replyTo: envelope.replyTo ?? null,
      depth: envelope.depth,
      ...(envelope.hold ? { hold: envelope.hold } : {}),
    },
  }
}

const isRunning = (sid: string) => Boolean(useCoworkRun.getState().runs[sid])
const isKnownSession = (sid: string) =>
  useCoworkSessions.getState().sessions.some((s) => s.id === sid)
const queueOf = (sid: string) => useMessageQueue.getState().getQueue(sid)

export function createMailboxDelivery(
  mailbox: DeliveryMailbox = sessionMailbox
) {
  /** Envelopes that already left the queue: drained, dismissed or cleared. */
  const handed = new Set<string>()
  /** One backend exchange per session at a time, so dedupe sees settled state. */
  const chains = new Map<string, Promise<void>>()

  const serialize = (sid: string, work: () => Promise<void>) => {
    const next = (chains.get(sid) ?? Promise.resolve())
      .then(work)
      .catch((e) => console.warn(`[mailbox] delivery for ${sid} failed:`, e))
    chains.set(sid, next)
    // Once settled and nothing newer was chained behind it, the entry only
    // holds a finished promise for a session that may never be seen again.
    void next.then(() => {
      if (chains.get(sid) === next) chains.delete(sid)
    })
    return next
  }

  const isKnownEnvelope = (sid: string, messageId: string) =>
    handed.has(messageId) ||
    queueOf(sid).some((m) => m.from?.messageId === messageId)

  const ingest = (sid: string, envelopes: MailEnvelope[], held: boolean) => {
    for (const envelope of envelopes) {
      if (envelope.to?.sessionId && envelope.to.sessionId !== sid) continue
      if (isKnownEnvelope(sid, envelope.id)) continue
      useMessageQueue.getState().enqueue(
        sid,
        // Mail the backend held for its chain guard never skips the wait,
        // even when the session is running.
        envelopeToQueued(envelope, held || Boolean(envelope.hold))
      )
    }
  }

  /**
   * Whether a wake-up may release this held message: mail the backend held
   * for its chain guard (`from.hold`) waits for the user, and so does a reply
   * while the session's last run was itself a wake-up.
   */
  const mayWake = (sid: string, m: QueuedMessage) => {
    if (!m.held || !m.from || m.from.hold) return false
    const { lastRunWasWake } = useSessionMessaging.getState()
    return !(m.from.depth > 0 && lastRunWasWake[sid])
  }

  /** Held mail that a wake-up may release now, given the loop guard. */
  const wakeable = (sid: string) => queueOf(sid).filter((m) => mayWake(sid, m))

  /**
   * Release this session's held mail if Automatic wake-ups allow it: the
   * setting is not turned off for it, it is idle, and it is in view. A session
   * that is not in view is brought into a split-view pane beside the one being
   * used, because a run can only be started by a session that is on screen;
   * the pane's arrival comes back through here. A reply (`depth > 0`) is not
   * auto-released while the session's last run was itself a wake-up, so two
   * sessions cannot wake each other in a loop.
   */
  const applyAutoWake = (sid: string) => {
    const { autoWake } = useSessionMessaging.getState()
    if (autoWake[sid] === false) return
    if (isRunning(sid)) return
    if (!isSessionInView(sid)) {
      if (wakeable(sid).length > 0) {
        useSplitConversation
          .getState()
          .addPane({ kind: 'cowork', refId: sid }, { behind: true })
      }
      return
    }
    let released = false
    for (const m of queueOf(sid)) {
      if (!mayWake(sid, m)) continue
      useMessageQueue.getState().release(sid, m.id)
      released = true
    }
    if (released) useSessionMessaging.getState().markWakeRequested(sid)
  }

  const syncSession = (sid: string) =>
    serialize(sid, async () => {
      if (!isKnownSession(sid)) return
      if (isRunning(sid)) {
        const envelopes = await mailbox.takeForDelivery(sid)
        // The run may have ended while the backend answered: held, then.
        ingest(sid, envelopes, !isRunning(sid))
        if (!isRunning(sid)) applyAutoWake(sid)
      } else {
        const envelopes = await mailbox.pending(sid)
        ingest(sid, envelopes, true)
        applyAutoWake(sid)
      }
    })

  const onEvent = (payload: MailboxUpdatedPayload | undefined) => {
    const sid = payload?.sessionId
    if (!sid || !isKnownSession(sid)) return Promise.resolve()
    return syncSession(sid)
  }

  /** Mail received while the app was closed, for every local session. */
  const sweep = () =>
    Promise.all(
      useCoworkSessions.getState().sessions.map((s) => syncSession(s.id))
    ).then(() => undefined)

  const handleQueueChange = (state: QueueState, prev: QueueState) => {
    for (const sid of Object.keys(prev.queues)) {
      const before = prev.queues[sid] ?? []
      const after = state.queues[sid] ?? []
      if (before === after) continue
      const afterById = new Map(after.map((m) => [m.id, m]))
      const drained: string[] = []
      let released = false
      for (const m of before) {
        if (!m.from) continue
        const now = afterById.get(m.id)
        if (!now) {
          rememberBounded(handed, m.from.messageId)
          // A claimed drain marks read itself (mailbox_claim).
          if (!m.held && !claiming.has(m.from.messageId)) {
            drained.push(m.from.messageId)
          }
        } else if (m.held && !now.held) {
          released = true
        }
      }
      if (released) {
        void serialize(sid, async () => {
          const envelopes = await mailbox.takeForDelivery(sid)
          ingest(sid, envelopes, !isRunning(sid))
        })
      }
      if (drained.length > 0) {
        void mailbox
          .markRead(sid, drained)
          .catch((e) => console.warn('[mailbox] mark read failed:', e))
      }
    }
  }

  const handleRunsChange = (
    runs: Record<string, unknown>,
    prev: Record<string, unknown>
  ) => {
    for (const sid of Object.keys(runs)) {
      if (!prev[sid]) useSessionMessaging.getState().noteRunStarted(sid)
    }
    for (const sid of Object.keys(prev)) {
      if (runs[sid]) continue
      for (const m of queueOf(sid)) {
        if (m.from && !m.held) useMessageQueue.getState().hold(sid, m.id)
      }
      applyAutoWake(sid)
    }
  }

  const start = () => {
    const offQueue = useMessageQueue.subscribe((state, prev) =>
      handleQueueChange(state, prev)
    )
    const offRuns = useCoworkRun.subscribe((state, prev) => {
      if (state.runs !== prev.runs) handleRunsChange(state.runs, prev.runs)
    })
    const offFocus = useCoworkSessions.subscribe((state, prev) => {
      if (state.currentId && state.currentId !== prev.currentId) {
        applyAutoWake(state.currentId)
      }
    })
    // A session opened in a split-view pane comes into view too.
    const offPanes = useSplitConversation.subscribe((state, prev) => {
      if (state.panes === prev.panes) return
      for (const p of state.panes) {
        if (p.kind !== 'cowork' || !p.refId) continue
        const before = prev.panes.some(
          (q) => q.kind === 'cowork' && q.refId === p.refId
        )
        if (!before) applyAutoWake(p.refId)
      }
    })
    const offSettings = useSessionMessaging.subscribe((state, prev) => {
      if (state.autoWake === prev.autoWake) return
      // Turning wake-ups back on for a session releases what waited for it.
      for (const sid of Object.keys(prev.autoWake)) {
        if (prev.autoWake[sid] === false && state.autoWake[sid] !== false) {
          applyAutoWake(sid)
        }
      }
    })
    return () => {
      offQueue()
      offRuns()
      offFocus()
      offPanes()
      offSettings()
    }
  }

  return {
    start,
    sweep,
    onEvent,
    syncSession,
    applyAutoWake,
    handleQueueChange,
    handleRunsChange,
  }
}

let singleton: ReturnType<typeof createMailboxDelivery> | null = null

export function getMailboxDelivery() {
  singleton ??= createMailboxDelivery()
  return singleton
}
