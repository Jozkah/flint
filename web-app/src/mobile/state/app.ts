// The phone app's state and the actions screens call. One runtime (client +
// event socket) per page; tests install their own with `installRuntime`.

import type {
  ApprovalRespondParams,
  ChatSendParams,
  CoworkSendParams,
  RemoteApproval,
  RemoteAsk,
  RemoteAskAnswer,
  RemotePrompt,
  RemoteEvent,
  RemoteMethod,
  RemoteMethods,
  RoomSendParams,
  SendResult,
  SessionKind,
  ThreadMessagesResult,
} from '@/lib/remote/protocol'
import { RemoteCallError, type Me, type RemoteClient } from '../api/client'
import type { ConnectionState, EventSocket } from '../api/events'
import { createStore } from './store'
import { studioJob } from './studio'
import { layout } from './layout'
import { hashToRoute, routeToHash, type HomeMode, type Route } from './router'
import { invalidate, peekAll, peekRpc, refresh } from './rpc'
import {
  addPending,
  alreadySaid,
  dropPending,
  dropStream,
  handleStreamEvent,
  isPending,
  live,
  markPending,
  markResolved,
  newClientId,
  setSnapshot,
  settlePending,
  type PendingSend,
  type SendMethod,
} from './live'
import { clearAttachments, outgoing, sentFiles } from './attachments'
import { t } from '../i18n'

export type Notice = {
  id: string
  kind: 'approval' | 'run' | 'room' | 'info'
  title: string
  body: string
  at: number
  route?: Route
  unread: boolean
  /** An approval the banner can answer in place. */
  requestId?: string
}

export type ThemePref = 'system' | 'light' | 'dark'

export type ComposerModel = { id: string; provider: string; name: string }

export type AppState = {
  auth: 'checking' | 'paired' | 'unpaired' | 'pairing'
  pairing: { code: string; computer?: string } | null
  conn: ConnectionState
  route: Route
  drawer: 'left' | 'right' | null
  /** The sidebar is put away where it would stay beside the page. */
  navHidden: boolean
  rightTab: string | null
  sheet: { name: string; props?: Record<string, unknown> } | null
  toast: { id: number; text: string } | null
  push: Notice | null
  notices: Notice[]
  me: Me | null
  computerName: string | null
  theme: ThemePref
  homeMode: HomeMode
  /** Conversations this phone asked to compact, until the computer answers. */
  compacting: Record<string, true>
  /** The Code tab's open files per Cowork session, and the one shown. */
  code: Record<string, { open: string[]; active: string | null }>
  composer: {
    model: ComposerModel | null
    /** Choices for the next chat; undefined follows the computer. */
    web?: boolean
    reason?: 'auto' | 'on' | 'off'
    budget: string
    cwMode: 'review' | 'ask' | 'auto' | 'bypass'
    access: 'review-only' | 'managed-worktree' | 'edit-folder'
  }
}

const THEME_KEY = 'flint-remote-theme'

function readTheme(): ThemePref {
  try {
    const v = globalThis.localStorage?.getItem(THEME_KEY)
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

const NAV_KEY = 'flint-remote-nav-hidden'

function readNavHidden(): boolean {
  try {
    return globalThis.localStorage?.getItem(NAV_KEY) === '1'
  } catch {
    return false
  }
}

/** What the start page is for: the address says so, else it stays as it was. */
const homeModeOf = (route: Route, current: HomeMode): HomeMode =>
  (route.name === 'home' && route.mode) || current

export const initialState = (): AppState => ({
  auth: 'checking',
  pairing: null,
  conn: 'offline',
  route: typeof location !== 'undefined' ? hashToRoute(location.hash) : { name: 'home' },
  drawer: null,
  navHidden: readNavHidden(),
  rightTab: null,
  sheet: null,
  toast: null,
  push: null,
  notices: [],
  me: null,
  computerName: null,
  theme: readTheme(),
  homeMode: homeModeOf(typeof location !== 'undefined' ? hashToRoute(location.hash) : { name: 'home' }, 'chat'),
  compacting: {},
  code: {},
  composer: {
    model: null,
    budget: 'Unlimited',
    cwMode: 'ask',
    // Other destinations need the computer's consent dialog.
    access: 'review-only',
  },
})

export const app = createStore<AppState>(initialState())
export const useApp = app.use

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

type Runtime = { client: RemoteClient; socket: EventSocket | null }
let runtime: Runtime | null = null

export function installRuntime(r: Runtime) {
  runtime = r
}

export function client(): RemoteClient {
  if (!runtime) throw new Error('remote runtime not installed')
  return runtime.client
}

export function socket(): EventSocket | null {
  return runtime?.socket ?? null
}

// ---------------------------------------------------------------------------
// Navigation, drawers, sheets, toasts
// ---------------------------------------------------------------------------

/** In-app steps above the entry page; kept in history.state so gesture Back and reloads cannot drift it. */
function appDepth(): number {
  const d = typeof history !== 'undefined' ? (history.state as { d?: unknown } | null)?.d : 0
  return typeof d === 'number' && d > 0 ? d : 0
}

export function go(route: Route) {
  closeAll()
  const hash = routeToHash(route)
  app.set((s) => ({ route, homeMode: homeModeOf(route, s.homeMode) }))
  if (typeof location !== 'undefined' && location.hash !== hash) {
    history.pushState({ d: appDepth() + 1 }, '', hash)
  }
  if (route.name === 'notifications') markNoticesRead()
}

/** Back within the app; on the first screen (nothing in-app to go back to) go to `fallback` instead of leaving the app. */
export function back(fallback: Route = { name: 'home' }) {
  closeAll()
  if (appDepth() > 0) {
    history.back()
  } else {
    go(fallback)
  }
}

/** Keeps the state in step with the hash (back gesture, manual edits). */
export function syncRouteFromHash() {
  if (typeof location === 'undefined') return
  if (location.hash.startsWith('#pair=')) return
  const route = hashToRoute(location.hash)
  closeAll()
  app.set((s) => ({ route, homeMode: homeModeOf(route, s.homeMode) }))
}

function setNavHidden(navHidden: boolean) {
  app.set({ navHidden })
  try {
    if (navHidden) globalThis.localStorage?.setItem(NAV_KEY, '1')
    else globalThis.localStorage?.removeItem(NAV_KEY)
  } catch {
    // Storage refused: it lasts until the page is reloaded.
  }
}

export function openDrawer(side: 'left' | 'right', tab?: string) {
  if (side === 'left' && layout() !== 'phone') return setNavHidden(false)
  app.set({ drawer: side, sheet: null, ...(tab ? { rightTab: tab } : {}) })
}

/** Closes one side, whether it covers the page or stands beside it. */
export function closeDrawer(side: 'left' | 'right') {
  if (side === 'left' && layout() !== 'phone') setNavHidden(true)
  else app.set({ drawer: null })
}

/** Closes whatever covers the page. A side panel beside it stays. */
export function closeAll() {
  app.set((s) => ({ drawer: s.drawer === 'right' && layout() === 'laptop' ? 'right' : null, sheet: null }))
}

export function openSheet(name: string, props?: Record<string, unknown>) {
  app.set({ sheet: { name, props } })
}

export function closeSheet() {
  app.set({ sheet: null })
}

let toastId = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null

export function toast(text: string) {
  const id = ++toastId
  app.set({ toast: { id, text } })
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (app.get().toast?.id === id) app.set({ toast: null })
  }, 2600)
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

export function setTheme(theme: ThemePref) {
  try {
    if (theme === 'system') globalThis.localStorage?.removeItem(THEME_KEY)
    else globalThis.localStorage?.setItem(THEME_KEY, theme)
  } catch {
    // Kept for this visit only.
  }
  app.set({ theme })
}

// ---------------------------------------------------------------------------
// Calls that change something on the computer
// ---------------------------------------------------------------------------

const LATER: Partial<Record<RemoteMethod, string>> = {
  'chat.send': t('app.later.send'),
  'cowork.send': t('app.later.send'),
  'room.send': t('app.later.roomSend'),
  'room.control': t('app.later.roomControl'),
  'run.stop': t('app.later.stop'),
  'approvals.respond': t('app.later.approvals'),
  'settings.set': t('app.later.settings'),
}

/** Why a call failed, in words for a toast. */
export function describeError(method: RemoteMethod, e: unknown): string {
  if (e instanceof RemoteCallError) {
    if (e.code === 'not_implemented') return t('app.laterUpdate', { what: LATER[method] ?? t('app.this') })
    if (e.code === 'forbidden') return e.message
    if (e.code === 'network') return t('app.cantReach')
    if (e.code === 'unavailable') return t('app.windowClosed')
    if (e.code === 'timeout') return t('app.timeout')
    if (e.code === 'unauthorized') return t('pairing.unpairedTitle')
    if (e.code === 'desktop_only') return `${e.message}.`
    return e.message
  }
  return t('app.wentWrong')
}

/** Calls a method that acts on the computer. The desktop's answer is shown
 * as is: a refusal (including `not_implemented`) becomes a toast and never
 * looks like success. */
export async function act<M extends RemoteMethod>(
  method: M,
  params: RemoteMethods[M]['params'],
  success?: string
): Promise<RemoteMethods[M]['result'] | undefined> {
  try {
    const result = await client().rpc(method, params)
    if (success) toast(success)
    return result
  } catch (e) {
    checkConnection(e)
    toast(describeError(method, e))
    return undefined
  }
}

/** After a call that got no answer: is the connection still there? */
export function checkConnection(e: unknown) {
  if (e instanceof RemoteCallError && (e.code === 'network' || e.code === 'timeout')) socket()?.kick()
}

const RETRYABLE = new Set(['network', 'timeout', 'unavailable'])
/** Tries on a connection that looks fine. The waits between them outlast the
 * socket's own check, which by then knows whether the connection is gone. */
const MAX_ATTEMPTS = 3
const RETRY_WAIT_MS = [1500, 4500]
/** With the connection away, how long to wait before trying all the same. */
const AWAY_WAIT_MS = 15_000
/** A message goes out by itself for this long. The computer recognises a
 * repeated send for 15 minutes (lib/remote/idempotency.ts), and one written
 * longer ago may no longer be wanted. */
const KEEP_TRYING_MS = 10 * 60_000

const isConnected = () => app.get().conn === 'connected'

/** The next time the connection comes back. */
function onceBack(): { back: Promise<void>; stop: () => void } {
  let stop = () => {}
  const back = new Promise<void>((resolve) => {
    let was = isConnected()
    stop = app.subscribe(() => {
      const now = isConnected()
      if (now && !was) resolve()
      was = now
    })
  })
  return { back, stop }
}

/** Waits `ms`, or less when the connection comes back. */
async function untilBack(ms: number): Promise<void> {
  const { back, stop } = onceBack()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([back, new Promise<void>((r) => (timer = setTimeout(r, ms)))])
  clearTimeout(timer)
  stop()
}

/** After a call that got no answer: has the socket check the connection, and
 * waits until it is worth trying again. */
export async function waitToRetry(ms = 1500): Promise<void> {
  socket()?.kick()
  await untilBack(isConnected() ? ms : AWAY_WAIT_MS)
}

type SendParams = Omit<ChatSendParams, 'clientId'> | Omit<CoworkSendParams, 'clientId'> | Omit<RoomSendParams, 'clientId'>
type SendOptions = { retryDelayMs?: number }

/** The last start of a conversation that got no answer: pressing Send again
 * on the same text may not start a second one. */
let unanswered: { request: string; clientId: string; at: number } | null = null

/** Shows a message as on its way, with the files picked for it. One
 * `clientId` per message, so the computer sends it once however many attempts
 * reach it. Null (with a toast) while its files are still uploading. */
function take(method: SendMethod, params: SendParams): PendingSend | null {
  const kind: SessionKind = method === 'chat.send' ? 'chat' : method === 'cowork.send' ? 'cowork' : 'room'
  const id = 'id' in params && params.id ? params.id : 'new'
  const box = id === 'new' ? 'new' : `${kind}:${id}`
  let files: PendingSend['files']
  // Files picked in this composer go with the message (rooms take none).
  if (kind !== 'room') {
    const out = outgoing(box)
    if (!out.ok) {
      toast(out.why)
      return null
    }
    if (out.any) {
      const text = [params.text, ...out.refs].filter(Boolean).join(out.refs.length ? ' ' : '')
      params = { ...params, text, ...(out.uploadIds.length ? { attachments: out.uploadIds } : {}) } as SendParams
      files = sentFiles(box)
    }
    // A conversation's files move to its bubble with the text; a new one's
    // stay in the box until the computer has it.
    if (id !== 'new') clearAttachments(box)
  }
  const request = JSON.stringify([method, params])
  const again = id === 'new' && unanswered?.request === request && Date.now() - unanswered.at < KEEP_TRYING_MS
  const p = {
    clientId: again ? unanswered!.clientId : newClientId(),
    kind,
    id,
    text: params.text,
    method,
    params: params as Record<string, unknown>,
    ...(files?.length ? { files } : {}),
    known: alreadySaid(params.text, peekAll<ThreadMessagesResult>(threadKey(id)).flatMap((r) => r.messages)),
  }
  return addPending(p, isConnected() ? 'sending' : 'waiting')
}

/** Messages to one conversation go one after another, in the order written. */
const lanes = new Map<string, Promise<unknown>>()

async function deliver(p: PendingSend, opts: SendOptions = {}): Promise<SendResult | undefined> {
  const isNew = p.id === 'new'
  const since = Date.now()
  const lane = `${p.kind}:${p.id}`
  const before = isNew ? undefined : lanes.get(lane)
  const run = (async () => {
    await before
    let last: unknown = new RemoteCallError('network', t('app.cantReach'))
    for (let tries = 0; Date.now() - since < KEEP_TRYING_MS; ) {
      // Discarded while it waited.
      if (!isPending(p.clientId)) return undefined
      const show = () => markPending(p.clientId, isConnected() ? 'sending' : 'waiting')
      show()
      const stopShowing = app.subscribe(show)
      const { back, stop } = onceBack()
      // A connection that died silently is found out in seconds this way,
      // where the request alone would take much longer to give up.
      socket()?.kick()
      // A request on a connection that has died may hang for long: once there
      // is a new one, ask again there.
      const r = await Promise.race([
        client()
          .rpc(p.method, { ...p.params, clientId: p.clientId } as never)
          .then((value) => ({ value: value as SendResult }), (error: unknown) => ({ error })),
        back,
      ])
      stop()
      stopShowing()
      if (!r) continue
      if ('value' in r) {
        settlePending(p.clientId, r.value)
        if (isNew) {
          unanswered = null
          if (p.kind !== 'room') clearAttachments('new')
        }
        for (const x of r.value.rejected ?? []) toast(`${x.name}: ${x.message}`)
        if (r.value.delivery === 'queued') toast(t('live.pending.queued'))
        else if (r.value.delivery === 'steered') toast(t('live.pending.steered'))
        invalidate(['sessions.list', 'thread.queue', 'status'])
        return r.value
      }
      last = r.error
      if (!RETRYABLE.has(last instanceof RemoteCallError ? last.code : '')) break
      if (isNew) unanswered = { request: JSON.stringify([p.method, p.params]), clientId: p.clientId, at: Date.now() }
      // A new conversation holds up its page, so it does not wait for long.
      if ((isNew || isConnected()) && ++tries >= MAX_ATTEMPTS) break
      if (!isConnected()) markPending(p.clientId, 'waiting')
      await waitToRetry(opts.retryDelayMs ?? RETRY_WAIT_MS[Math.max(0, tries - 1)])
    }
    // A new conversation's text stays in the composer; nothing to show.
    if (isNew) dropPending(p.clientId)
    else settlePending(p.clientId, null)
    toast(describeError(p.method, last))
    return undefined
  })()
  if (!isNew) {
    lanes.set(lane, run)
    void run.finally(() => {
      if (lanes.get(lane) === run) lanes.delete(lane)
    })
  }
  return run
}

/**
 * Sends a message, shown at once as on its way. Without a connection it waits
 * and goes out when that is back. Returns the computer's answer, or undefined
 * (with a toast) when it did not take it.
 */
export async function sendMessage(method: SendMethod, params: SendParams, opts: SendOptions = {}): Promise<SendResult | undefined> {
  const p = take(method, params)
  return p ? deliver(p, opts) : undefined
}

/** Sends to a conversation that is open: true as soon as the message shows
 * there, which is when the message box may let go of it. */
export function postMessage(method: SendMethod, params: SendParams): boolean {
  const p = take(method, params)
  if (p) void deliver(p)
  return p !== null
}

/** Tries a failed send again, under its original id. */
export function retrySend(p: PendingSend) {
  markPending(p.clientId, isConnected() ? 'sending' : 'waiting')
  return deliver(p)
}

/** Answers an approval; says so when the computer (or another phone)
 * answered it first. */
export async function respondApproval(
  a: Pick<RemoteApproval, 'requestId' | 'threadId'>,
  decision: ApprovalRespondParams['decision'],
  scope: NonNullable<ApprovalRespondParams['scope']> = 'once',
  label?: string,
  choice?: string
) {
  const words = label ?? (decision === 'deny' ? t('app.denied') : t('app.allowedOnce'))
  const r = await act('approvals.respond', {
    requestId: a.requestId,
    decision,
    ...(decision === 'allow' ? { scope, ...(choice ? { choice } : {}) } : {}),
  })
  if (!r) return undefined
  if (r.status === 'gone') {
    markResolved(a.requestId, { by: 'computer', label: t('app.answeredOnComputer'), threadId: a.threadId })
    toast(t('app.alreadyAnswered'))
  } else {
    markResolved(a.requestId, { by: 'phone', label: t('app.fromPhone', { words }), threadId: a.threadId })
    toast(t('app.fromPhone', { words }))
  }
  invalidate(['approvals.list', 'status', 'cowork.get', 'rooms.get', 'sessions.list'])
  return r
}

/** Answers a Cowork run's question from this phone (`null`: skip it). */
export async function respondAsk(a: Pick<RemoteAsk, 'requestId' | 'threadId'>, answers: RemoteAskAnswer[] | null) {
  const r = await act('asks.respond', { requestId: a.requestId, threadId: a.threadId, answers })
  if (!r) return undefined
  if (r.status === 'gone') {
    markResolved(a.requestId, { by: 'computer', label: t('app.answeredOnComputer'), threadId: a.threadId })
    toast(t('app.alreadyAnswered'))
  } else {
    const words = answers ? t('app.answered') : t('app.skipped')
    markResolved(a.requestId, { by: 'phone', label: t('app.fromPhone', { words }), threadId: a.threadId })
  }
  invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
  return r
}

/** Answers one of the computer's other prompts with an action it offers. */
export async function respondPrompt(p: Pick<RemotePrompt, 'id' | 'threadId'>, action: string, label: string) {
  const r = await act('approvals.prompt', { id: p.id, action })
  if (!r) return undefined
  if (r.status === 'gone') {
    markResolved(p.id, { by: 'computer', label: t('app.answeredOnComputer'), threadId: p.threadId })
    toast(t('app.alreadyAnswered'))
  } else {
    markResolved(p.id, { by: 'phone', label: t('app.fromPhone', { words: label }), threadId: p.threadId })
  }
  invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
  return r
}

/** Asks for the reply being written in a conversation (opening it, or after
 * a gap or a reconnect). */
export async function syncStream(kind: SessionKind, id: string) {
  try {
    setSnapshot(id, await client().rpc('stream.get', { kind, id }))
  } catch {
    // The stored messages still show; the next event starts a new stream.
  }
}

/** Follows a conversation's events while a screen shows it: subscribes to
 * its topic and, now and after every reconnect, catches up. */
export function followThread(kind: SessionKind, id: string): () => void {
  const off = socket()?.follow(`thread:${id}`)
  void syncStream(kind, id)
  let was = app.get().conn
  const stop = app.subscribe(() => {
    const conn = app.get().conn
    if (conn === 'connected' && was !== 'connected') void syncStream(kind, id)
    was = conn
  })
  return () => {
    stop()
    off?.()
  }
}

/** For controls with no RPC yet (rename, delete, export ...). */
export function notYet(what = t('app.this')) {
  toast(t('app.notYet', { what }))
}

// ---------------------------------------------------------------------------
// Events from the computer
// ---------------------------------------------------------------------------

let noticeSeq = 0
let pushTimer: ReturnType<typeof setTimeout> | null = null

/** Whether a notice's conversation is the one being looked at. */
function onScreen(to?: Route) {
  const { route } = app.get()
  if (!to || !('id' in to) || !('id' in route) || document.visibilityState === 'hidden') return false
  return to.name === route.name && to.id === route.id
}

export function addNotice(n: Omit<Notice, 'id' | 'at' | 'unread'>, push = true) {
  // The end of a run needs no word when its result is on the screen.
  if ((n.kind === 'run' || n.kind === 'room') && onScreen(n.route)) return
  const notice: Notice = { ...n, id: `n${++noticeSeq}`, at: Date.now(), unread: true }
  app.set((s) => ({ notices: [notice, ...s.notices].slice(0, 100) }))
  if (push && app.get().route.name !== 'notifications') {
    app.set({ push: notice })
    if (pushTimer) clearTimeout(pushTimer)
    pushTimer = setTimeout(() => {
      if (app.get().push?.id === notice.id) app.set({ push: null })
    }, n.kind === 'approval' ? 9000 : 5000)
  }
}

export function markNoticesRead() {
  app.set((s) => ({ notices: s.notices.map((n) => (n.unread ? { ...n, unread: false } : n)) }))
}

/** Cache-key prefix of one conversation's messages (params start with id). */
const threadKey = (id: string) => `thread.messages ${JSON.stringify({ id }).slice(0, -1)}`

const KIND_WORD: Record<SessionKind, string> = { chat: t('home.modes.chat'), cowork: t('home.modes.cowork'), room: t('room.crumb') }

/** The kind of a conversation this phone has listed; Cowork when unknown. */
const kindOf = (id: string): SessionKind =>
  peekRpc('sessions.list', {})?.sessions.find((x) => x.id === id)?.kind ?? 'cowork'

export function handleEvent(e: RemoteEvent) {
  switch (e.type) {
    case 'approval.requested':
      invalidate(['approvals.list', 'status', 'sessions.list', 'cowork.get', 'rooms.get'])
      addNotice({
        kind: 'approval',
        title: t('notifications.approval'),
        body: t('app.wantsToUse', { tool: e.toolName }),
        route: { name: e.kind ?? kindOf(e.threadId), id: e.threadId },
        // The id puts Allow and Deny on the banner itself.
        ...(e.openToAnswer ? {} : { requestId: e.requestId }),
      })
      break
    case 'ask.requested':
      invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
      addNotice({
        kind: 'approval',
        title: t('notifications.question'),
        body: e.question || t('app.questionBody'),
        route: { name: 'cowork', id: e.threadId },
      })
      break
    case 'prompt.requested':
      invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
      addNotice({
        kind: 'approval',
        title: t('home.needsYou'),
        body: e.title,
        route: e.threadId ? { name: kindOf(e.threadId), id: e.threadId } : { name: 'notifications' },
      })
      break
    case 'prompt.resolved': {
      const shown = peekRpc('prompts.list', {})?.prompts.find((p) => p.id === e.id)
      if (shown && !live.get().resolved[e.id]) {
        markResolved(e.id, { by: 'computer', label: t('app.answeredOnComputer'), threadId: shown.threadId })
      }
      invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
      break
    }
    case 'ask.resolved': {
      // Answered on the computer (or another phone) while this phone showed it.
      const shown = peekRpc('asks.list', {})?.asks.find((a) => a.requestId === e.requestId)
      if (shown && !live.get().resolved[e.requestId]) {
        markResolved(e.requestId, { by: 'computer', label: t('app.answeredOnComputer'), threadId: shown.threadId })
      }
      invalidate(['approvals.list', 'asks.list', 'prompts.list', 'status', 'sessions.list', 'cowork.get'])
      break
    }
    case 'approval.resolved': {
      // Answered on the computer (or another phone) while this phone showed it.
      const shown = peekRpc('approvals.list', {})?.approvals.find((a) => a.requestId === e.requestId)
      if (shown && !live.get().resolved[e.requestId]) {
        markResolved(e.requestId, { by: 'computer', label: t('app.answeredOnComputer'), threadId: shown.threadId })
      }
      if (app.get().push?.requestId === e.requestId) app.set({ push: null })
      invalidate(['approvals.list', 'status', 'sessions.list', 'cowork.get'])
      break
    }
    case 'stream.delta':
    case 'stream.tool':
    case 'stream.toolRemoved':
    case 'stream.done': {
      const out = handleStreamEvent(e)
      if (out.gap) void syncStream(out.gap.kind, out.gap.id)
      if (e.type === 'stream.tool') invalidate([`cowork.changes`, 'cowork.activity'])
      if (out.finished) {
        const { id } = out.finished
        void refresh([threadKey(id), 'cowork.get', 'cowork.changes', 'cowork.activity', 'thread.queue', 'rooms.get']).then(() => {
          dropStream(id)
          // The context and speed of the reply that is stored by now.
          invalidate(['chat.details'])
        })
      }
      break
    }
    case 'thread.updated':
      invalidate([
        'thread.queue',
        e.kind === 'room' ? 'rooms.get' : e.kind === 'cowork' ? 'cowork.get' : 'sessions.list',
        'chat.details',
      ])
      if (app.get().compacting[e.id]) {
        const compacting = { ...app.get().compacting }
        delete compacting[e.id]
        app.set({ compacting })
      }
      void refresh([threadKey(e.id)])
      break
    case 'run.started':
      invalidate(['status', 'sessions.list', `${e.kind === 'room' ? 'rooms' : e.kind}.get`])
      break
    case 'run.finished':
      // What it asked for can no longer be allowed.
      invalidate(['approvals.list', 'status', 'sessions.list', 'thread.messages', 'cowork.get', 'rooms.get'])
      addNotice(
        {
          kind: e.kind === 'room' ? 'room' : 'run',
          title: t('app.runFinished', { kind: KIND_WORD[e.kind] }),
          body: t('app.openResult'),
          route: { name: e.kind, id: e.id },
        },
        e.kind !== 'chat'
      )
      break
    case 'notification':
      addNotice({ kind: 'info', title: e.title, body: e.body })
      break
    case 'studio.progress':
      studioJob.set({ job: e.job })
      if (!e.job) invalidate(['studio.'])
      break
    case 'studio.updated':
      invalidate(['studio.status', 'studio.gallery', 'library.list'])
      break
  }
}
