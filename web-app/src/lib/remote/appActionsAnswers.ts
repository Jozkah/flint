// `RemoteActions` for answering: approvals, asks, prompts, message actions and
// interrupted turns.

import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { allApprovalRequests, useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { answerAsk } from '@/lib/coworkRunner'
import { appAsks } from './appAsks'
import { appPrompts, respondAppPrompt } from './appPrompts'
import { offeredScopes } from './details'
import { remoteApi } from './api'
import { waitForChatActions } from './composer'
import { useMessages } from '@/hooks/useMessages'
import { withDocumentsOf } from './question'
import { sentTextOf } from './sessionViews'
import type { RemoteActions } from './actions'

export function answerActions(): Pick<
  RemoteActions,
  | 'findApproval'
  | 'chooseApproval'
  | 'resolveApproval'
  | 'findAsk'
  | 'answerAsk'
  | 'chatAct'
  | 'findPrompt'
  | 'respondPrompt'
  | 'recoverInterrupted'
  | 'permissions'
> {
  return {
    findApproval: (requestId) => {
      const entry = allApprovalRequests(useToolApprovalRequests.getState()).find(
        (a) => a.requestId === requestId
      )
      if (!entry) return null
      return {
        toolCallId: entry.toolCallId,
        scopes: offeredScopes(entry),
        ...(entry.choice ? { choices: entry.choice.options.map((o) => o.id) } : {}),
      }
    },

    chooseApproval: (toolCallId, requestId, optionId) =>
      useToolApprovalRequests.getState().chooseOption(toolCallId, requestId, optionId),

    resolveApproval: (toolCallId, requestId, decision) =>
      useToolApprovalRequests.getState().resolveApproval(toolCallId, decision, requestId),

    findAsk: (threadId, requestId) =>
      appAsks().find((a) => a.threadId === threadId && a.requestId === requestId) ?? null,

    // Through the run that asked, exactly as the desktop's card answers: the
    // run's own resolver settles the card and applies what the answer means
    // (leaving plan mode, continuing an accepted proposal).
    answerAsk: (threadId, requestId, answers) => answerAsk(threadId, requestId, answers),

    chatAct: async (id, action) => {
      const entry = await waitForChatActions(id)
      if (!entry) return false
      if (action.type === 'regenerate') entry.regenerate(action.messageId)
      else {
        // The phone edits what it was shown, which leaves the documents out.
        const asked = useMessages.getState().getMessages(id).find((m) => m.id === action.messageId)
        entry.edit(action.messageId, asked?.role === 'user' ? withDocumentsOf(sentTextOf(asked), action.text) : action.text)
      }
      return true
    },

    findPrompt: (id) => appPrompts().find((p) => p.id === id) ?? null,
    respondPrompt: (id, action) => respondAppPrompt(id, action),

    // The completed steps are kept and the unfinished reply with them, as the
    // desktop's "Continue" on an interrupted turn does.
    recoverInterrupted: (id) => {
      useCoworkSessions.getState().recoverInFlight(id, 'continue')
    },

    permissions: async () => {
      const status = await remoteApi.getStatus().catch(() => null)
      return status
        ? { approvals: status.config.allowApprovals, alwaysAllow: status.config.allowAlwaysAllow }
        : null
    },
  }
}
