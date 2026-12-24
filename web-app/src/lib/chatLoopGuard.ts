/**
 * The run-loop guard (`runLoopGuard.ts`) for Chat.
 *
 * Cowork checks every call against the run's history and stops a run that has
 * stopped getting anywhere. Chat had no such check: a model calling a tool
 * that kept failing ran until the consecutive auto-approval prompt ("50 tool
 * calls ran without asking. Continue?"), which only offered to go on.
 *
 * A Chat turn is everything the model does in answer to one user message.
 * The history is keyed by that user message (`chatTurnId`), not by the
 * assistant message id: a provider or transport that starts a new assistant
 * message for each step of the auto-resubmit would otherwise reset the
 * history every step, and a model calling the same tools over and over was
 * never seen to repeat anything.
 *
 * A trip refuses the call and tells the model to change course, and the turn
 * goes on. A model that keeps looping after that is told to stop and explain,
 * leaving it one more reply; if it calls tools again it has used that reply,
 * and the turn is ended (`end: true`).
 */

import {
  detectLoop,
  loopFinalTurnNote,
  loopSteerNote,
  loopStopMessage,
  newLoopRecovery,
  takeLoopRecovery,
  type LoopRecovery,
  type LoopVerdict,
  type ObservedCall,
} from '@/lib/runLoopGuard'

type TurnHistory = {
  turnId: string
  calls: ObservedCall[]
  /** The step whose call was refused with the word to stop and explain. */
  stoppedAt: number | null
  recovery: LoopRecovery
  /** Model responses of this turn whose calls have started running. */
  steps: number
}

const turns = new Map<string, TurnHistory>()

/** Drop a deleted thread's turn history. */
export function forgetChatLoopGuard(threadId: string): void {
  turns.delete(threadId)
}

function historyFor(threadId: string, turnId: string): TurnHistory {
  const known = turns.get(threadId)
  if (known && known.turnId === turnId) return known
  const fresh: TurnHistory = {
    turnId,
    calls: [],
    stoppedAt: null,
    recovery: newLoopRecovery(),
    steps: 0,
  }
  turns.set(threadId, fresh)
  return fresh
}

type TurnMessage = {
  role: string
  parts?: ReadonlyArray<{ type: string; state?: unknown }>
}

/** Whether the reply to the last user message has no earlier step with tools. */
function isFirstStep(messages: ReadonlyArray<TurnMessage>): boolean {
  const asked = messages.map((m) => m.role).lastIndexOf('user')
  if (asked < 0) return false
  const parts = messages.slice(asked + 1).flatMap((m) => m.parts ?? [])
  // The latest step may hold calls that already failed inside the stream.
  const latest = parts.map((p) => p.type).lastIndexOf('step-start')
  return !(latest < 0 ? parts : parts.slice(0, latest)).some(
    (p) => p.state === 'output-available' || p.state === 'output-error'
  )
}

/**
 * Called once per model response, before its calls run. Returns its number.
 *
 * A first step starts the history afresh, because answering the same user
 * message again (Regenerate) is a new attempt: the reply it replaces may have
 * been stopped, and the new one would end at its first call.
 */
export function beginChatStep(
  threadId: string,
  turnId: string,
  messages: ReadonlyArray<TurnMessage>
): number {
  if (isFirstStep(messages)) turns.delete(threadId)
  return ++historyFor(threadId, turnId).steps
}

export type ChatLoopStop = {
  verdict: LoopVerdict & { tripped: true }
  /** What the refused call returns to the model (and shows in its card). */
  errorText: string
  /** The same word to the model without a refused call. */
  note: string
  /** The model was already told once this turn: end the turn now. */
  end: boolean
}

/**
 * Checked before a Chat tool call runs. Returns why it must not run, or null.
 * `step` is the call's model response, from `beginChatStep`.
 */
export function chatLoopStop(
  threadId: string,
  turnId: string,
  step = 0
): ChatLoopStop | null {
  const turn = historyFor(threadId, turnId)
  const verdict = detectLoop(turn.calls)
  if (!verdict.tripped) return null
  if (
    turn.stoppedAt === null &&
    takeLoopRecovery(turn.recovery, verdict, turn.calls)
  ) {
    turn.calls = []
    const note = loopSteerNote(verdict)
    return {
      verdict,
      errorText:
        `This call was not run. ${note} ` +
        'If this call already was a different approach, send it again.',
      note,
      end: false,
    }
  }
  // Calls sent together with the refused one came before the model was told.
  const end = turn.stoppedAt !== null && step > turn.stoppedAt
  turn.stoppedAt ??= step
  const note = `${loopStopMessage(verdict)}\n\n${loopFinalTurnNote(verdict)}`
  return {
    verdict,
    errorText: note,
    note,
    end,
  }
}

/** Records how a Chat tool call ended, for the next check. */
export function noteChatToolCall(
  threadId: string,
  turnId: string,
  call: ObservedCall
): void {
  historyFor(threadId, turnId).calls.push(call)
}

/**
 * The turn a Chat tool call belongs to: the last user message in the
 * conversation, which stays the same across every step of an auto-resubmitted
 * reply. Falls back to the assistant message when there is no user message.
 */
export function chatTurnId(
  messages: ReadonlyArray<{ id: string; role: string }>,
  assistantMessageId: string
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return `user:${messages[i].id}`
  }
  return `assistant:${assistantMessageId}`
}

export const __testing = { reset: () => turns.clear() }
