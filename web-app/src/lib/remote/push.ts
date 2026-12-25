// What the desktop asks the remote server to send as Web Push. The server
// decides who gets it (devices subscribed, switches on, no page showing,
// quiet hours); this only says what happened, in a few words. No message
// text, tool arguments or paths: a notification shows on a lock screen and
// passes through the browser vendor's push service (encrypted, but still).

import { pt } from './text'
import { truncate } from '../text'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useThreads } from '@/hooks/useThreads'
import {
  allApprovalRequests,
  useToolApprovalRequests,
} from '@/hooks/useToolApprovalRequests'
import { useRoomsStore } from '@/lib/rooms/store'
import { usePrStatusStore } from '@/stores/pr-status-store'
import { watchChatRuns } from './chatRuns'
import type { PushNotice, RemoteEvent, SessionKind } from './protocol'
import { kindOfConversation, watchIds } from './events'
import { openToAnswer } from './details'
import { asksIn } from './appAsks'
import { appPrompts } from './appPrompts'
import { useAccessRequests } from '@/lib/accessRequests'
import { useBrowserAgentPrompt } from '@/hooks/useBrowserAgentPrompt'
import { useTeamConflictRequests } from '@/hooks/useTeamConflictRequests'
import { useContextSizeApproval } from '@/hooks/useModelContextApproval'
import { useChatSessions } from '@/stores/chat-session-store'

export type PushEmit = (event: RemoteEvent) => void

/** The phone app's path for a conversation. */
export const pushUrl = (kind: SessionKind, id: string) => `/m/#/${kind}/${encodeURIComponent(id)}`

const clip = (s: string, n = 60) => truncate(s, n)

export function approvalNotice(a: { requestId: string; toolName: string; threadId: string } & Parameters<typeof openToAnswer>[0], where: { kind: SessionKind; title?: string }): PushNotice {
  return {
    category: 'approval',
    title: pt('approvalWaiting'),
    body: where.title ? `${clip(where.title)}: ${a.toolName}` : a.toolName,
    url: pushUrl(where.kind, a.threadId),
    tag: `approval-${a.requestId}`,
    // The id is what puts Allow and Deny on the notification itself.
    ...(openToAnswer(a) ? {} : { requestId: a.requestId }),
  }
}

/** A question is waiting. Sent as an approval: both mean "the run is stopped
 * until you answer", and share the phone's switch. No answer buttons on the
 * notification itself -- a question is answered in the app. */
export function askNotice(threadId: string, title: string | undefined): PushNotice {
  return {
    category: 'approval',
    title: pt('question'),
    body: title ? clip(title) : pt('questionBody'),
    url: pushUrl('cowork', threadId),
    tag: `ask-${threadId}`,
  }
}

/** One of the other blocking prompts is waiting. No path or address in the
 * notification: only that something needs an answer, and where. */
export function promptNotice(p: { id: string; kind: string; threadId?: string }, where?: { kind: SessionKind; title?: string }): PushNotice {
  const what =
    p.kind === 'access'
      ? pt('accessPush')
      : p.kind === 'domain'
        ? pt('domainPush')
        : p.kind === 'conflict'
          ? pt('conflictPush')
          : pt('decisionPush')
  return {
    category: 'approval',
    title: what,
    body: where?.title ? clip(where.title) : pt('openToAnswer'),
    url: p.threadId && where ? pushUrl(where.kind, p.threadId) : '/m/#/notifications',
    tag: `prompt-${p.id}`,
  }
}

export function runEndNotice(
  kind: 'chat' | 'cowork',
  id: string,
  title: string | undefined,
  ending: { stoppedBy?: string | null; errorText?: string | null } | undefined
): PushNotice {
  const failed = !!ending?.errorText
  // `done` is how a run that finished its work ends.
  const stopped = !failed && !!ending?.stoppedBy && ending.stoppedBy !== 'done'
  const where = title ? clip(title) : kind === 'chat' ? 'Your chat' : 'Your Cowork session'
  if (failed || stopped) {
    return {
      category: 'runFailed',
      title: failed ? 'Run failed' : 'Run stopped',
      body: where,
      url: pushUrl(kind, id),
      tag: `run-${id}`,
    }
  }
  return {
    category: kind === 'chat' ? 'chatReply' : 'runFinished',
    title: kind === 'chat' ? 'Reply finished' : 'Run finished',
    body: where,
    url: pushUrl(kind, id),
    tag: `run-${id}`,
  }
}

type PrLike = { number: number; title: string; state: string; checks: { failed: number } }

/** A PR that merged or whose checks started failing since `prev`. */
export function prNotice(prev: PrLike | undefined, next: PrLike, sessionId: string | null): PushNotice | null {
  const url = sessionId ? pushUrl('cowork', sessionId) : '/m/'
  if (next.state === 'merged' && prev && prev.state !== 'merged') {
    return { category: 'pr', title: pt('prMerged', { number: next.number }), body: clip(next.title), url, tag: `pr-${next.number}` }
  }
  if (next.checks.failed > 0 && prev && prev.checks.failed === 0) {
    return { category: 'pr', title: pt('checksFailed', { number: next.number }), body: clip(next.title), url, tag: `pr-${next.number}` }
  }
  return null
}

function sessionWhere(id: string): { kind: SessionKind; title?: string } {
  const kind = kindOfConversation(id)
  const title =
    kind === 'cowork'
      ? useCoworkSessions.getState().sessions.find((s) => s.id === id)?.title
      : kind === 'room'
        ? useRoomsStore.getState().summaries.find((r) => r.id === id)?.title
        : useThreads.getState().threads[id]?.title
  return { kind, title }
}

/** Starts asking for pushes; returns the function that stops it. */
export function startPushForwarding(emit: PushEmit): () => void {
  const send = (n: PushNotice) => emit({ type: 'push.notify', ...n })
  let roomStatus = useRoomsStore.getState().room?.status
  let journalLen = useRoomsStore.getState().journal.length
  let prs = new Map<string, PrLike>()
  let promptIds = new Set(appPrompts().map((p) => p.id))
  const checkPrompts = () => {
    const now = appPrompts()
    for (const p of now) {
      if (!promptIds.has(p.id)) send(promptNotice(p, p.threadId ? sessionWhere(p.threadId) : undefined))
    }
    promptIds = new Set(now.map((p) => p.id))
  }
  const stops = [
    useAccessRequests.subscribe(checkPrompts),
    useBrowserAgentPrompt.subscribe(checkPrompts),
    useTeamConflictRequests.subscribe(checkPrompts),
    useContextSizeApproval.subscribe(checkPrompts),
    watchIds(
      useToolApprovalRequests,
      (s) => new Set(allApprovalRequests(s).map((a) => a.requestId)),
      ({ added }, s) => {
        const byId = new Map(allApprovalRequests(s).map((a) => [a.requestId, a]))
        for (const id of added) {
          const a = byId.get(id)
          if (a) send(approvalNotice(a, sessionWhere(a.threadId)))
        }
      }
    ),
    watchIds(
      useCoworkRun,
      (s) => new Set(asksIn(s.liveTurns).map((a) => `${a.threadId} ${a.requestId}`)),
      ({ added }) => {
        for (const key of added) {
          const threadId = key.split(' ')[0]
          send(askNotice(threadId, sessionWhere(threadId).title))
        }
      }
    ),
    watchIds(
      useCoworkRun,
      (s) => new Set(Object.keys(s.runs)),
      ({ removed }, s) => {
        for (const id of removed) {
          send(runEndNotice('cowork', id, sessionWhere(id).title, s.outcomes[id]))
        }
      }
    ),
    watchChatRuns({
      finished: (id) => {
        const failed = useChatSessions.getState().sessions[id]?.status === 'error'
        send(runEndNotice('chat', id, sessionWhere(id).title, failed ? { errorText: 'error' } : undefined))
      },
    }),
    useRoomsStore.subscribe((s) => {
      const room = s.room
      if (room && room.status !== roomStatus && room.status === 'awaiting-user') {
        send({ category: 'roomWaiting', title: pt('roomWaiting'), body: clip(room.title), url: pushUrl('room', room.id), tag: `room-${room.id}` })
      }
      roomStatus = room?.status
      if (room && s.journal.length > journalLen) {
        const fresh = s.journal.slice(journalLen)
        if (fresh.some((r) => r.type === 'message' && r.message.kind === 'synthesis')) {
          send({ category: 'synthesis', title: pt('synthesisReady'), body: clip(room.title), url: pushUrl('room', room.id), tag: `synthesis-${room.id}` })
        }
      }
      journalLen = s.journal.length
    }),
    usePrStatusStore.subscribe((s) => {
      const next = new Map<string, PrLike>()
      for (const [folder, entry] of Object.entries(s.byFolder)) {
        const l = entry.lookup
        if (l?.kind !== 'found') continue
        next.set(folder, l.pr)
        const n = prNotice(prs.get(folder), l.pr, coworkForFolder(folder))
        if (n) send(n)
      }
      prs = next
    }),
  ]
  return () => stops.forEach((stop) => stop())
}

function coworkForFolder(folder: string): string | null {
  const s = useCoworkSessions.getState().sessions.find((x) => x.folder === folder)
  return s?.id ?? null
}
