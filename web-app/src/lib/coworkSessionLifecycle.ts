import { clearNotices } from '@/lib/coworkRunNotices'
import { useSubagentQuestions } from '@/lib/coworkSubagentQuestions'
import { forgetSessionSubagents } from '@/lib/coworkSubagentHistory'
import { forgetLaunchApprovals } from '@/lib/coworkSubagentLaunchGate'
import { abortRun } from '@/lib/coworkRunner'
import { holdQueueThenStop } from '@/lib/chatSteering'
import { waitForRunEnd } from '@/lib/sessionStopListener'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions, type CoworkSession } from '@/hooks/useCoworkSessions'
import { useCoworkActivity } from '@/hooks/useCoworkActivity'
import { useCoworkActiveWork } from '@/hooks/useCoworkActiveWork'
import { useCoworkOrigins } from '@/hooks/useCoworkOrigins'
import { useFileActivity } from '@/hooks/useFileActivity'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { useMessageQueue } from '@/stores/message-queue-store'
import { usePrStatusStore } from '@/stores/pr-status-store'
import {
  notifySessionArchived,
  notifySessionRemoved,
  notifySessionRestored,
} from '@/lib/mailboxPresence'
import { useSessionMessaging } from '@/hooks/useSessionMessaging'
import { useWorkProfiles } from '@/hooks/useWorkProfiles'
import { coworkWebSearchScope, useWebSearchChoice } from '@/hooks/useWebSearchChoice'
import { useCoworkWorktrees } from '@/hooks/useCoworkWorktrees'
import { sessionMailbox } from '@/lib/sessionMailbox'
import { archiveApi, archiveEnabled, trackArchiveWork } from '@/lib/archive'

/**
 * Delete a Cowork session, stopping its run first (janhq/jan#8905).
 *
 * Deleting a session that was running used to leave its run streaming into a
 * session that no longer existed, with its questions and approvals still
 * pending. Now the run is stopped -- that run only; other sessions keep
 * theirs -- and everything held for the session is dropped, so a late event
 * from the stopped run finds nothing to write to and is refused.
 */
export function deleteCoworkSession(
  id: string,
  opts?: { keepRecords?: boolean }
): void {
  // The model stream, the tool loop, every subagent and any open question.
  abortRun(id, 'deleted')
  useCoworkRun.getState().forgetSession(id)
  useToolApprovalRequests.getState().clearPendingForThread(id)
  // A temporary Git grant is scoped to the conversation and dies with it.
  useToolApprovalRequests.getState().forgetTemporaryGit(id)
  useMessageQueue.getState().clearQueue(id)
  // An archive is not a delete: a tombstone would block registering the
  // session again after a restore. Marked BEFORE the session leaves the list,
  // because the presence subscription reacts to that removal synchronously.
  if (opts?.keepRecords) notifySessionArchived(id)
  useCoworkSessions.getState().deleteSession(id, opts)
  // The activity record is keyed by session; leaving it behind would keep a
  // deleted session's workflows in the store forever.
  useCoworkActivity.getState().dropSession(id)
  // The file record is keyed by session too; leaving it behind would keep a
  // deleted session's paths in storage indefinitely.
  useFileActivity.getState().forget(id)
  // Teardown, not completion: the session is gone, so nothing is left to hold
  // its authority in place. Its work items would otherwise keep a deleted
  // session marked busy for the life of the app session.
  useCoworkActiveWork.getState().clearSession(id)
  // The origin ledger describes a run whose transcript is about to be gone.
  useCoworkOrigins.getState().forget(id)
  // Its finished subagents can no longer be resumed.
  forgetSessionSubagents(id)
  // Nor launched again under approvals given to it (F7x1-003).
  forgetLaunchApprovals(id)
  clearNotices(id)
  useSubagentQuestions.getState().forgetSession(id)
  // Other sessions can no longer reach it; mail to it becomes undeliverable.
  if (!opts?.keepRecords) notifySessionRemoved(id)
  // Its recorded pull requests and claims; an archived session keeps them
  // for a restore.
  if (!opts?.keepRecords) usePrStatusStore.getState().forgetSession(id)
  // The persisted per-session maps keep an entry for an archived session (a
  // restore finds its choices again), but not for a deleted one.
  if (!opts?.keepRecords) {
    useWorkProfiles.getState().dropScope(id)
    useWebSearchChoice.getState().dropScope(coworkWebSearchScope(id))
  }
  useSessionMessaging.getState().forget(id)
}

/** The most an archive waits for a stopped run to save what it was at. */
const RUN_ENDS_MS = 5_000

/**
 * Archive a Cowork session, then tear it down (a failed archive leaves the
 * session where it is). What is kept: the session itself, and the worktree
 * record, so a restore can find the branch again and a later purge can remove
 * it. Archiving never discards a worktree; `removeWorktree` only says the
 * purge should, and the purge refuses while the worktree holds unmerged work.
 * Its prompt snapshots and other records stay until the purge.
 *
 * Returns false when the archive is off, so the caller runs the old delete.
 */
export function archiveCoworkSession(
  id: string,
  removeWorktree: boolean
): Promise<boolean> {
  // Tracked as one operation, so the Archive page waits until the session is
  // both archived and gone from the live list.
  return trackArchiveWork(
    (async () => {
      if (!(await archiveEnabled())) return false
      // A run saves its question and its work when it ends, so it ends first.
      const runId = useCoworkRun.getState().runs[id]?.runId
      if (runId) {
        holdQueueThenStop([id], () => abortRun(id))
        await waitForRunEnd(id, runId, RUN_ENDS_MS)
      }
      const session = useCoworkSessions.getState().sessions.find((s) => s.id === id)
      if (!session) return false
      const worktree = useCoworkWorktrees.getState().bySession[id] ?? null
      await archiveApi.put(
        'cowork',
        id,
        session.title,
        { session },
        { worktree, discardOnPurge: removeWorktree && worktree !== null }
      )
      deleteCoworkSession(id, { keepRecords: true })
      return true
    })()
  )
}

/** Put an archived Cowork session (and its worktree record) back. */
export function restoreCoworkSession(payload: unknown, extra: unknown): boolean {
  const session = (payload as { session?: CoworkSession } | null)?.session
  if (!session || typeof session.id !== 'string') return false
  const worktree = (extra as { worktree?: unknown } | null)?.worktree
  if (worktree && typeof worktree === 'object') {
    useCoworkWorktrees.setState((s) =>
      s.bySession[session.id]
        ? s
        : {
            bySession: {
              ...s.bySession,
              [session.id]: worktree as never,
            },
          }
    )
  }
  notifySessionRestored(session.id)
  // Clears a backend tombstone (from a build that tombstoned on archive) so the
  // presence sync's register is accepted. Best effort, like all presence calls.
  void Promise.resolve(
    sessionMailbox.revive({
      sessionId: session.id,
      displayName: session.title,
      folder: session.folder,
    })
  ).catch((e) => console.warn('[mailbox] revive failed:', e))
  return useCoworkSessions.getState().restoreSession(session)
}
