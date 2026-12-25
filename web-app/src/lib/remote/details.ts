// Pure mappers from the desktop's own records to the phone's wire shapes
// (protocol.ts). Kept apart from `sources.ts`, which reads the stores, so they
// can be tested with plain data.

import { pt } from './text'
import type { UIMessage } from 'ai'
import { toolKind } from '@/lib/toolKind'
import { canTemporarilyAllowGit, type ApprovalChoice } from '@/hooks/useToolApprovalRequests'
import type { SecretWriteFinding } from '@/lib/secretWrite'
import { mainArgOf, toolCallFailed } from '@/lib/activityDetail'
import {
  describePermissionRequest,
  requestSubject,
  type ApprovalScope,
  type PermissionMessage,
} from '@/lib/permissionRequest'
import type { Room } from '@/lib/rooms/types'
import type { TodoList } from '@/types/coworkSession'
import { roomStatus } from './handlers'
import type {
  CoworkDetail,
  CoworkTodo,
  RemoteApproval,
  RemoteAttachment,
  RemoteMessage,
  RemoteNote,
  RemoteToolStep,
  RoomDetail,
} from './protocol'

type ToolLikePart = {
  type: string
  toolName?: string
  toolCallId?: string
  state?: string
  input?: unknown
  output?: unknown
}

const WEB_TOOL = /^web_|^fetch$|browser/

/** Where a Cowork tool came from, as the desktop's timeline row labels it. */
export function toolOrigin(name: string): string {
  if (WEB_TOOL.test(name)) return 'Web'
  const mcp = name.match(/^(?:mcp__)?([A-Za-z0-9-]+)(?:__|\.)[A-Za-z0-9_-]+$/)
  if (mcp) return `MCP · ${mcp[1]}`
  return 'Workspace'
}

/** The tool calls in one UI message, in order. */
export function toolStepsOf(
  message: UIMessage,
  awaiting: ReadonlySet<string> = new Set()
): RemoteToolStep[] {
  const out: RemoteToolStep[] = []
  for (const raw of message.parts ?? []) {
    const part = raw as ToolLikePart
    const isTool = part.type === 'dynamic-tool' || part.type.startsWith('tool-')
    if (!isTool) continue
    const name = part.type === 'dynamic-tool' ? (part.toolName ?? 'tool') : part.type.slice('tool-'.length)
    const id = part.toolCallId ?? `${message.id}:${out.length}`
    const isAwaiting = awaiting.has(id)
    const failed =
      part.state === 'output-error' ||
      part.state === 'output-denied' ||
      (part.state === 'output-available' && toolCallFailed(part.state, part.output))
    const status: RemoteToolStep['status'] = isAwaiting
      ? 'awaiting'
      : failed
        ? 'failed'
        : part.state === 'output-available'
          ? 'done'
          : 'running'
    const arg = mainArgOf(part.input)
    const input = clipped(part.input)
    const output = clipped(part.output ?? (part as { errorText?: unknown }).errorText)
    out.push({
      id,
      name,
      kind: toolKind({ name, state: failed ? 'output-error' : part.state, awaitingApproval: isAwaiting }),
      status,
      ...(arg ? { arg } : {}),
      origin: toolOrigin(name),
      ...(input ? { input } : {}),
      ...(output ? { output } : {}),
    })
  }
  return out
}

/** What a tool step shows of a value when opened. */
export const MAX_TOOL_TEXT = 1500
/** A reply's reasoning, as much as a phone needs to follow it. */
export const MAX_REASONING = 6000

/** How much of a tool value is scanned for media before it is cut. */
const SCAN_LIMIT = 16_384

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

function clipped(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  let text: string
  if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value, null, 1)
    } catch {
      return undefined
    }
  }
  // Only the start is ever shown: scan a bounded prefix, not megabytes.
  if (text.length > SCAN_LIMIT) text = text.slice(0, SCAN_LIMIT)
  // Inline media would be megabytes of base64 and nothing a phone can read.
  text = text.replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/gi, '[media]')
  return text.trim() ? cut(text, MAX_TOOL_TEXT) : undefined
}

type AnyPart = { type: string; text?: string; mediaType?: string; filename?: string; data?: unknown }

const mediaKind = (mime: string | undefined): RemoteAttachment['kind'] =>
  mime?.startsWith('image/') ? 'image' : mime?.startsWith('audio/') ? 'audio' : mime?.startsWith('video/') ? 'video' : 'file'

const KIND_NAME: Record<RemoteAttachment['kind'], string> = { image: 'Image', audio: 'Audio', video: 'Video', file: 'File' }

/** A settled question as one line: what was asked, and what was answered. */
function askNote(data: unknown): RemoteNote | null {
  const ask = data as {
    state?: string
    request?: { questions?: { id: string; question: string }[] }
    answers?: { id: string; selected?: string[]; custom_input?: string }[]
  }
  if (ask?.state !== 'answered' && ask?.state !== 'cancelled') return null
  const questions = ask.request?.questions ?? []
  if (ask.state === 'cancelled') {
    return { kind: 'answered', text: pt('skipped', { questions: questions.map((q) => q.question).join(' · ') }) }
  }
  const lines = questions.map((q) => {
    const a = ask.answers?.find((x) => x.id === q.id)
    const said = a?.custom_input?.trim() || (a?.selected ?? []).join(', ')
    return `${q.question} ${said || '(no answer)'}`
  })
  return lines.length ? { kind: 'answered', text: lines.join('\n') } : null
}

/**
 * What a stored message holds besides its text and tool calls: the reasoning,
 * the files sent with it (names only), and the lines the desktop draws in the
 * transcript (compacted here, stopped by another session, a question and its
 * answer).
 */
export function messageExtrasOf(message: UIMessage): Pick<RemoteMessage, 'reasoning' | 'attachments' | 'notes'> {
  let reasoning = ''
  const attachments: RemoteAttachment[] = []
  const notes: RemoteNote[] = []
  for (const raw of message.parts ?? []) {
    const part = raw as AnyPart
    if (part.type === 'reasoning' && part.text) reasoning += (reasoning ? '\n\n' : '') + part.text
    else if (part.type === 'file') {
      const kind = mediaKind(part.mediaType)
      attachments.push({ name: part.filename?.trim() || KIND_NAME[kind], kind })
    } else if (part.type === 'data-compaction') {
      const n = (part.data as { summarizedCount?: number } | undefined)?.summarizedCount
      notes.push({ kind: 'compaction', text: n ? pt('compactedN', { n }) : pt('compacted') })
    } else if (part.type === 'data-session-stop') {
      const d = part.data as { fromName?: string; reason?: string } | undefined
      notes.push({ kind: 'stopped', text: d?.reason ? pt('stoppedReason', { name: d?.fromName || pt('anotherSession'), reason: cut(d.reason, 300) }) : pt('stopped', { name: d?.fromName || pt('anotherSession') }) })
    } else if (part.type === 'data-ask') {
      const note = askNote(part.data)
      if (note) notes.push(note)
    }
  }
  const thought = reasoning.trim()
  return {
    ...(thought ? { reasoning: cut(thought, MAX_REASONING) } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(notes.length ? { notes } : {}),
  }
}

export function todosOf(list: TodoList | undefined): CoworkTodo[] {
  if (!list) return []
  return list.phases.flatMap((phase) => phase.tasks.map((task) => ({
    text: task.content,
    // A dropped task is behind you, as in the desktop's count.
    status: task.status === 'abandoned' ? 'completed' : task.status === 'completed' || task.status === 'in_progress' ? task.status : 'pending',
  })))
}

export function coworkDetailOf(session: {
  id: string
  title: string
  folder: string | null
  mode?: 'review' | 'ask' | 'auto' | 'bypass'
  planMode?: boolean
  access?: 'review-only' | 'managed-worktree' | 'edit-folder'
  model?: { provider: string; id: string }
  todos?: TodoList
  lastUsage?: { prompt_tokens?: number; completion_tokens?: number }
}): CoworkDetail {
  const group = session.folder?.split(/[\\/]/).filter(Boolean).pop()
  return {
    id: session.id,
    title: session.title,
    status: 'idle',
    folder: session.folder,
    ...(group ? { group } : {}),
    mode: session.mode ?? (session.planMode ? 'review' : 'auto'),
    access: session.access ?? 'review-only',
    model: session.model ? { id: session.model.id, provider: session.model.provider } : null,
    todos: todosOf(session.todos),
    usage: session.lastUsage
      ? { inputTokens: session.lastUsage.prompt_tokens ?? 0, outputTokens: session.lastUsage.completion_tokens ?? 0 }
      : null,
  }
}

export function roomDetailOf(room: Room): RoomDetail {
  return {
    id: room.id,
    title: room.title,
    objective: room.objective,
    status: roomStatus(room.status),
    roomStatus: room.status,
    mode: room.mode,
    participants: room.participants
      .filter((p) => !p.removed)
      .sort((a, b) => a.order - b.order)
      .map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        model: p.model.id,
        provider: p.model.provider,
        toolAccess: p.toolAccess,
        ...(p.reasoning ? { reasoning: p.reasoning } : {}),
      })),
    moderator: {
      enabled: room.moderator.enabled,
      name: room.moderator.name,
      model: room.moderator.model?.id ?? null,
      ...(room.moderator.model?.provider ? { provider: room.moderator.model.provider } : {}),
    },
    nextSpeakerId: room.nextSpeakerId,
    round: room.round,
    folder: room.folder ?? null,
    limits: {
      maxRounds: room.limits.maxRounds,
      maxTurns: room.limits.maxTurns,
      maxTotalTokens: room.limits.maxTotalTokens,
      maxOutputTokensPerTurn: room.limits.maxOutputTokensPerTurn,
      maxCostUsd: room.limits.maxCostUsd,
      maxDurationMs: room.limits.maxDurationMs,
    },
    usage: {
      turns: room.usage.turns,
      rounds: room.usage.rounds,
      tokens: room.usage.inputTokens + room.usage.outputTokens,
      costUsd: room.usage.costUsd,
      activeMs: room.usage.activeMs,
    },
  }
}

type Translate = (key: string, values?: Record<string, unknown>) => string

const SCOPE_WIRE: Record<ApprovalScope, RemoteApproval['scopes'][number]['scope']> = {
  'allow-once': 'once',
  'allow-thread': 'thread',
  'allow-always': 'always',
}

/** The run's own question for a project folder. Its yes is a folder picked in
 * a dialog on the computer, so a phone can only say no. */
const ATTACH_FOLDER_TOOL = 'attach_folder'

/** The scopes a prompt's card offers; none when nothing can be allowed. */
export function offeredScopes(
  pending: Parameters<typeof describePermissionRequest>[0] & {
    held?: string
    secret?: readonly unknown[]
  }
): RemoteApproval['scopes'][number]['scope'][] {
  if (pending.held || pending.toolName === ATTACH_FOLDER_TOOL) return []
  if (pending.secret?.length) return ['once']
  const scopes = describePermissionRequest(pending).scopesOffered.map((s) => SCOPE_WIRE[s])
  // The desktop card's "Allow all temporarily" (#45), offered for routine
  // Git remote operations only.
  return canTemporarilyAllowGit(pending.toolName, pending.input, pending.threadIsEphemeral === true)
    ? [...scopes, 'temporary']
    : scopes
}

/** Whether a prompt must be answered on its card: a yes or no without it
 * would miss a choice, a warning, or that nothing can be allowed. */
export const openToAnswer = (pending: {
  toolName: string
  held?: string
  secret?: readonly unknown[]
  choice?: unknown
}): boolean =>
  Boolean(pending.held || pending.choice || pending.secret?.length) || pending.toolName === ATTACH_FOLDER_TOOL

/** A pending prompt in the words of the desktop's approval card. */
export function approvalOf(
  pending: {
    requestId: string
    threadId: string
    toolName: string
    serverName?: string
    input?: unknown
    workspaceLabel?: string
    taskContext?: string
    threadIsEphemeral?: boolean
    alwaysAsk?: boolean
    conversationProgram?: string
    requestedAt?: number
    origin?: string
    preview?: string
    held?: string
    secret?: SecretWriteFinding[]
    shownInput?: unknown
    choice?: ApprovalChoice
    chosenId?: string
  },
  t: Translate
): RemoteApproval {
  // The masked arguments, when the desktop's card shows those: a secret in a
  // flagged write never leaves the computer.
  const input = pending.secret?.length ? pending.shownInput : pending.input
  const req = describePermissionRequest({ ...pending, input })
  const say = (m: PermissionMessage) => t(m.key, m.values)
  const subject = requestSubject(input, req.resources, pending.toolName)
  const offered = offeredScopes(pending)
  const folder = pending.toolName === ATTACH_FOLDER_TOOL
  const secret = pending.secret?.length ? pending.secret : null
  const why = pending.held ? t('rooms:approvals.heldHint') : folder ? t('permissions:childApprovals.attachFolder.body') : req.reason
  return {
    requestId: pending.requestId,
    threadId: pending.threadId,
    toolName: pending.toolName,
    ...(pending.serverName ? { serverName: pending.serverName } : {}),
    title: folder
      ? t('permissions:childApprovals.attachFolder.title')
      : secret
        ? t('permissions:secretWrite.title')
        : say(req.action),
    ...(subject && !folder ? { subject } : {}),
    ...(why ? { why } : {}),
    consequences: pending.held || folder ? [] : secret ? [t('permissions:secretWrite.hint')] : req.consequences.map(say),
    scopes: req.scopesOffered.flatMap((scope) => {
      const e = req.scopeExplanations[scope]
      return e && offered.includes(SCOPE_WIRE[scope])
        ? [{ scope: SCOPE_WIRE[scope], label: say(e.label), explanation: say(e.explanation), broader: e.broader }]
        : []
    }).concat(
      offered.includes('temporary')
        ? [{ scope: 'temporary' as const, label: t('permissions:scope.allowGitTemporary'), explanation: t('permissions:scope.allowGitTemporaryExplanation'), broader: true }]
        : []
    ),
    argumentsJson: req.technicalDetails.argumentsJson,
    ...(pending.requestedAt ? { requestedAt: pending.requestedAt } : {}),
    ...(pending.origin ? { origin: pending.origin } : {}),
    ...(pending.preview ? { preview: clipPreview(pending.preview) } : {}),
    ...(secret
      ? {
          allowLabel: t('permissions:secretWrite.writeAnyway'),
          found: secret.slice(0, 3).map((f) => ({ where: `${f.file}:${f.line}`, rule: f.rule, snippet: f.snippet })),
        }
      : {}),
    ...(pending.held ? { denyLabel: t('rooms:approvals.dismiss') } : {}),
    ...(folder ? { denyLabel: t('permissions:childApprovals.attachFolder.decline'), onComputer: true } : {}),
    ...(pending.choice
      ? { choice: { ...pending.choice, defaultId: pending.chosenId ?? pending.choice.defaultId } }
      : {}),
  }
}

/** A diff longer than this is cut: the phone shows the start and says so. */
export const MAX_PREVIEW = 12_000

function clipPreview(diff: string): string {
  return diff.length > MAX_PREVIEW ? `${diff.slice(0, MAX_PREVIEW)}\n… (cut; see the full change on the computer)` : diff
}
