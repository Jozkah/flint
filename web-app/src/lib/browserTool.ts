/**
 * The agent's interactive `browser` tool, renderer side.
 *
 * The browser itself is a separate, throwaway, confined Chromium started by
 * the backend (`browser/session.rs` in the agent-tools crate): Flint's own
 * webview and profile are never involved. This module is the part that needs
 * the user -- the approval for acting on a page -- and the mirror that lets the
 * user watch what the agent is doing (`useBrowserToolMirror`) and take over
 * (`browserTakeover.ts`).
 *
 * The backend classifies every call too and refuses what the renderer did not
 * vouch for, so nothing here is trusted to have asked.
 */
import { invokeCommand as invoke } from '@/lib/backend'
import { truncate } from '@/lib/text'

export const BROWSER_TOOL_NAME = 'browser'

/** The event the backend announces the agent's browser activity on. */
export const BROWSER_TOOL_EVENT = 'browser-tool-activity'

/**
 * How a call is gated, mirroring `browser_tool::class_of` in Rust:
 * looking at a page the run already opened runs without asking; acting on it
 * is asked like a write; `open` and `evaluate` are asked every time.
 */
export type BrowserCallClass = 'read' | 'act' | 'open' | 'evaluate'

const READ_ACTIONS = new Set([
  'snapshot',
  'screenshot',
  'console',
  'wait',
  'scroll',
  'close',
])

export function browserCallClass(input: unknown): BrowserCallClass {
  const action =
    input && typeof input === 'object'
      ? (input as { action?: unknown }).action
      : undefined
  const name = typeof action === 'string' ? action.trim().toLowerCase() : ''
  if (READ_ACTIONS.has(name)) return 'read'
  if (name === 'open') return 'open'
  if (name === 'evaluate') return 'evaluate'
  // A missing or unknown action counts as acting, never as looking.
  return 'act'
}

/** Asked every time, whatever a grant or a mode says. */
export const browserAlwaysAsks = (c: BrowserCallClass): boolean =>
  c === 'open' || c === 'evaluate'

/**
 * The refusal for an `open` the backend would reject (`confine::local_origin`):
 * anything but an http(s) page on this machine, or a URL with credentials in
 * it. Said before the user is asked, so nobody approves a call that cannot
 * work. `null` when the URL is fine (or this is not an open).
 */
export function browserOpenRefusal(input: unknown): string | null {
  if (browserCallClass(input) !== 'open') return null
  const raw = (input as { url?: unknown }).url
  const outside =
    'browser only opens pages served from this machine (localhost, 127.0.0.1 or [::1]); it has no network beyond the app under test, on purpose. To read a public page use web_fetch, or turn on the browser agent in Settings > Agent tools. Do not retry browser open for this URL.'
  if (typeof raw !== 'string') return null
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return outside
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopback =
    host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
  if (!loopback) return outside
  if (url.username || url.password) {
    return 'browser does not open a URL with credentials in it.'
  }
  return null
}

/** What the user is shown when the backend cannot name the target. */
export function localBrowserSummary(input: unknown): string {
  const a = (input && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >
  const s = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '')
  const action = s('action') || '?'
  switch (action) {
    case 'open':
      return `browser open ${truncate(s('url') || '?', 200)}`
    case 'type':
      return `browser type into ${s('ref') || '?'} (${s('text').length} characters)`
    case 'press':
      return `browser press ${truncate(s('key') || '?', 40)}`
    case 'evaluate':
      return `browser evaluate script in the page: ${truncate(s('expression') || '?', 300)}`
    default:
      return s('ref') ? `browser ${action} ${s('ref')}` : `browser ${action}`
  }
}

/**
 * One line naming what the call will do, with the element named as the last
 * snapshot called it. Asked of the backend, which holds the snapshot; falls
 * back to the call's own words.
 */
export async function describeBrowserCall(
  input: unknown,
  threadId: string,
  ask: (threadId: string, input: unknown) => Promise<string> = (id, i) =>
    invoke<string>('browser_tool_describe', { threadId: id, input: i })
): Promise<string> {
  try {
    const line = await ask(threadId, input)
    if (line) return line
  } catch {
    // The summary is a convenience; the question is still asked.
  }
  return localBrowserSummary(input)
}

/**
 * End the agent browser of a conversation or Cowork session, and Flint's control
 * of the shared pane with it: its run was stopped, or the thread was deleted.
 * Best effort and quiet -- there is usually nothing to close, and this must
 * never fail a run's ending.
 *
 * `spareUser`: the run is over by itself, or the user looked at something else.
 * A browser they had taken over then stays until they hand it back.
 */
export async function closeBrowserSession(
  id: string | null | undefined,
  spareUser = false,
  close: (id: string, spareUser: boolean) => Promise<unknown> = (i, spare) =>
    invoke('browser_tool_close', { id: i, spareUser: spare })
): Promise<void> {
  if (!id) return
  try {
    await close(id, spareUser)
  } catch {
    // Not in the desktop app, or already gone.
  }
}

/**
 * Before a call is put to the user: waits while they have control of that
 * browser, so nobody is asked about a page they are in the middle of using.
 * What to tell the model when the call is not to run any more, because the page
 * was changed since the model chose it (`chosenAt`); `null` when it may be asked
 * about.
 */
export async function awaitBrowserTurn(
  input: unknown,
  threadId: string,
  chosenAt?: number,
  ask: (threadId: string, input: unknown, chosenAt?: number) => Promise<string | null> = (id, i, at) =>
    invoke<string | null>('browser_tool_turn', { threadId: id, input: i, chosenAt: at })
): Promise<string | null> {
  try {
    return (await ask(threadId, input, chosenAt)) || null
  } catch {
    // The backend waits by itself as well; this only spares a question.
    return null
  }
}

/** The arguments as shown in a prompt: typed text is a count, not the text. */
export function browserInputForPrompt(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const a = { ...(input as Record<string, unknown>) }
  if (typeof a.text === 'string' && a.action === 'type') {
    a.text = `[${a.text.length} characters]`
  }
  return a
}
