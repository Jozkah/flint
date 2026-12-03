import { sensitiveCall } from '@/lib/approvalClassify'

/**
 * How a conversation answers tool approval prompts.
 *
 * - `ask`: every call that is not covered by a grant shows a card.
 * - `auto-approve`: calls that only read run without asking; sensitive calls
 *   (destructive, host, remote or writing MCP tools) still ask.
 * - `bypass`: nothing asks. Plan mode, deny rules, spend caps and secret
 *   redaction still refuse, as they do for the app-wide Bypass.
 */
export type PermissionMode = 'ask' | 'auto-approve' | 'bypass'

export const PERMISSION_MODES: readonly PermissionMode[] = [
  'ask',
  'auto-approve',
  'bypass',
]

export const isPermissionMode = (value: unknown): value is PermissionMode =>
  value === 'ask' || value === 'auto-approve' || value === 'bypass'

/**
 * The mode a conversation runs in: its own choice when it made one, else the
 * app-wide default from Settings > Permissions.
 */
export function resolvePermissionMode(
  defaultMode: PermissionMode | undefined,
  threadModes: Record<string, PermissionMode> | undefined,
  threadId: string | undefined
): PermissionMode {
  const own = threadId ? threadModes?.[threadId] : undefined
  if (isPermissionMode(own)) return own
  return isPermissionMode(defaultMode) ? defaultMode : 'ask'
}

/** The parts of a waiting approval card the mode decision reads. */
export type PendingForMode = {
  toolName: string
  serverName?: string
  input?: unknown
  /** The card must be answered by a person whatever the mode. */
  alwaysAsk?: boolean
  /** A write that holds a line that looks like a secret. */
  secret?: unknown[]
  /** A question with options: it needs an answer, not a yes. */
  choice?: unknown
  /** The run behind it has gone; only a deny clears it. */
  held?: unknown
}

/**
 * Whether switching a conversation to `mode` answers a card that is already
 * waiting, the same way a new call would be answered in that mode.
 *
 * Questions (`choice`) and cards whose run is gone (`held`) are never answered
 * here: they need a person. `ask` answers nothing. `auto-approve` leaves every
 * card it would still have asked about: always-ask tools, destructive commands,
 * secret writes and sensitive calls.
 */
export function modeAnswersPending(
  mode: PermissionMode,
  entry: PendingForMode
): boolean {
  if (entry.choice || entry.held) return false
  if (mode === 'bypass') return true
  if (mode !== 'auto-approve') return false
  if (entry.alwaysAsk || entry.secret?.length) return false
  return !sensitiveCall(entry.toolName, entry.serverName, entry.input)
}
