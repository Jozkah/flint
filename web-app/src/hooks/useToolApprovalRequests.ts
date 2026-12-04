import { create } from 'zustand'
import { useToolApproval } from './useToolApproval'
import { getServiceHub } from '@/hooks/useServiceHub'
import { fingerprintFor } from '@/lib/mcpFingerprint'
import { toast } from 'sonner'
import { i18n } from '@/i18n/react-i18next-compat'
import { errorText } from '@/lib/errorText'
import { secretWriteReason, type SecretWriteFinding } from '@/lib/secretWrite'
import { resolveServerFingerprint } from '@/lib/mcpServerIdentity'
import { ALWAYS_ASK_TOOLS } from '@/lib/sessionMessagingTools'
import { isSelfApprovalTool } from '@/lib/selfApprovalTools'
import {
  bashDestructiveReason,
  canTemporarilyAllowGit,
  cleanRefusalReason,
  sensitiveCall,
} from '@/lib/approvalClassify'
import { forget, remember } from '@/lib/approvalRecords'
import {
  autoApprovePauseReason,
  noteAutoApproved,
  resetAutoApproveStreak,
  useAutoApproveLimit,
} from '@/hooks/useAutoApproveLimit'
import { rememberCommand, repeatCommandKey } from '@/lib/repeatedCommand'
import { similarToolCall } from '@/lib/similarToolCall'
import { modeAnswersPending } from '@/lib/chatPermissionMode'
import { commandEditable } from '@/lib/commandEditable'
import {
  EVERYWHERE_CHOICE,
  SCOPABLE_TOOLS,
  addScopedRule,
  approvalScopeOptions,
  buildScopeChoice,
  isAbsolutePath,
  scopeFromChoiceId,
  type ApprovalScopeWire,
} from '@/lib/approvalScopes'

/**
 * One structured choice a request asks for next to the allow/deny answer: the
 * campaign plan card asks how tasks work (on their own inside their folder, or
 * asking for every action). The recommended option is selected until the
 * person picks another, and the decision reports which one was in force.
 */
export type ApprovalChoice = {
  question: string
  options: { id: string; label: string; description?: string }[]
  /** Selected until the person chooses; the recommended option. */
  defaultId: string
}

/**
 * What the prompt can say about a call beyond its name. All optional, so a
 * caller that only knows the name still gets a working prompt.
 */
export type ApprovalRequestContext = {
  /** The call's arguments, shown sanitized in the prompt. */
  input?: unknown
  /**
   * Ask even when a standing grant would answer: the call is destructive, or
   * the run has gone a long time without asking.
   */
  alwaysAsk?: boolean
  /** See `PermissionRequestInput.conversationProgram`. */
  conversationProgram?: string
  /**
   * Told which answer the user gave, before the request resolves, and which
   * option of `choice` was selected when there is one.
   */
  onDecision?: (decision: ApprovalDecision, chosenId?: string) => void
  /** A structured choice to put to the person with the decision. */
  choice?: ApprovalChoice
  /** Why the call is being made, only when the caller actually knows. */
  taskContext?: string
  /** Folder or project the call works in. */
  workspaceLabel?: string
  /**
   * The approved scope the destructive-command check compares paths against:
   * every folder the call may delete inside without being asked. Takes
   * precedence over `workspaceLabel`. Left out, the label is used when it is
   * an absolute path (a display label is ignored); otherwise the scope is
   * unknown (every absolute path counts as outside, so the call is asked about).
   */
  workspaceRoots?: readonly string[]
  /**
   * The caller already ran the destructive-command check itself -- through the
   * filesystem, with the real roots -- and reflected any finding in
   * `alwaysAsk` and `taskContext`. The text-only check here is then skipped,
   * so it cannot contradict the more accurate answer.
   */
  destructiveChecked?: boolean
  /**
   * Count a call a standing grant would answer toward the consecutive
   * auto-approval limit, under this key (the conversation). Past the limit
   * the call is put to the user instead; any prompt shown starts the count
   * over. Callers that count on their own (Cowork) leave it out.
   */
  autoApproveStreak?: string
  /** The thread id is reused by the next conversation (temporary chat). */
  threadIsEphemeral?: boolean
  /**
   * The server's security fingerprint, when the caller already has it. `null`
   * means it was looked up and is unknown; left out, it is looked up here.
   */
  serverFingerprint?: string | null
  /** The diff a file-changing call would make, shown before it is allowed. */
  preview?: string
  /**
   * The lines of a write the credential scan flagged. Makes this the "This
   * write looks like it contains a secret" card: asked every time, answered
   * for this one write only, and never covered by a standing grant.
   */
  secret?: SecretWriteFinding[]
  /**
   * The arguments as the card shows them, when they differ from `input`: a
   * write with a flagged line shows it masked. `input` is what runs.
   */
  shownInput?: unknown
  /**
   * Who is asking, when it is not the conversation's own agent: a subagent or
   * a team child. Their calls are not parts of any message on screen, so the
   * prompt cannot sit under a tool card and is shown on its own instead.
   */
  origin?: string
  /**
   * The asking run's signal. When it aborts, the prompt is withdrawn -- taken
   * off screen, shown or queued -- and answered no, so a stopped run's
   * question cannot be answered afterwards.
   */
  signal?: AbortSignal
  /**
   * Asked when `signal` aborts: a label (e.g. `room paused`) keeps the card on
   * screen, held, instead of withdrawing it. The run is still answered no at
   * once; a held card can only be denied or expire (`expireHeld`), never
   * allowed, so nothing stale is ever replayed.
   */
  holdOnAbort?: () => string | null
}

export type PendingApproval = {
  /**
   * This request, as distinct from any other under the same call id. An
   * answer names it, so a click meant for one request can never land on the
   * next one shown in its place.
   */
  requestId: string
  toolCallId: string
  toolName: string
  threadId: string
  /** MCP server the tool belongs to, so the prompt can offer to trust it. */
  serverName?: string
  /** The diff a file-changing call would make, shown before it is allowed. */
  preview?: string
  /** The flagged lines of a write the credential scan stopped, when it did. */
  secret?: SecretWriteFinding[]
  /** The arguments with flagged values masked, for display only. */
  shownInput?: unknown
  /**
   * Who is asking, when it is not the conversation's own agent: a subagent or
   * a team child. Their calls are not parts of any message on screen, so the
   * prompt cannot sit under a tool card and is shown on its own instead.
   */
  origin?: string
  /**
   * The definition of `serverName` the user is being asked about. A grant
   * recorded from this prompt is bound to it.
   */
  serverFingerprint?: string
  input?: unknown
  taskContext?: string
  workspaceLabel?: string
  threadIsEphemeral?: boolean
  /**
   * Asked every time unless a recognized single-process action has its own
   * explicit standing grant. Temporary Git grants are another narrow case.
   */
  alwaysAsk?: boolean
  conversationProgram?: string
  onDecision?: (decision: ApprovalDecision, chosenId?: string) => void
  /** The structured choice put with this request, if any. */
  choice?: ApprovalChoice
  /** The option the person selected so far; the default until they pick. */
  chosenId?: string
  /**
   * The form for "Always" on a file change or a command: the scopes the
   * backend would accept for this call, and the folder it was asked about. Set
   * once they arrive; a card without one answers "Always" as it always did.
   */
  scopeForm?: { root: string; options: ApprovalScopeWire[] }
  /** When the prompt was raised (ms since epoch), to tell a long wait. */
  requestedAt?: number
  /** Set when the asking run was paused: shown, but it can no longer be allowed. */
  held?: string
  resolve: (approved: boolean) => void
}

/**
 * Scope of the grant. `allow-always` trusts the tool's whole server when it has
 * one, since trusting a server tool-by-tool is the same decision repeated.
 * `allow-git-temporary` is deliberately renderer-memory only and expires with
 * the app session; it never becomes a standing persisted grant.
 */
export type ApprovalDecision =
  | 'allow-once'
  | 'allow-thread'
  | 'allow-git-temporary'
  | 'allow-always'
  | 'deny'

/** Why a request that resolved `false` did so. */
export type ApprovalRefusal = 'denied' | 'cancelled'

type ToolApprovalRequestsState = {
  pending: Record<string, PendingApproval>
  queued: Record<string, PendingApproval[]>
  refusals: Record<string, ApprovalRefusal>
  /** What the person typed with a deny, by call id, until the loop takes it. */
  refusalReasons: Record<string, string>
  /**
   * A shell command the person rewrote before allowing it once, by call id,
   * until the loop takes it. Only ever set for `bash`, only kept with
   * `allow-once`, and never turned into a standing grant.
   */
  editedInputs: Record<string, { command: string }>
  approvedFingerprints: Record<string, string>
  answeredByPrompt: Record<string, true>
  bypassedCalls: Record<string, true>
  allowedOnceCommands: Record<string, string[]>
  temporaryGitThreads: Record<string, true>
  /**
   * The flagged lines a person allowed on a write's own card, by call id,
   * until the write takes them, so the write does not ask a second time.
   */
  secretAcks: Record<string, string>

  requestApproval: (
    toolCallId: string,
    toolName: string,
    threadId: string,
    serverName?: string,
    context?: ApprovalRequestContext
  ) => Promise<boolean>
  resolveApproval: (
    toolCallId: string,
    decision: ApprovalDecision,
    requestId?: string,
    /** Why the person said no. Only kept with `deny`. */
    reason?: string
  ) => void
  /**
   * Allow every approval a thread is waiting on, once. For the moment a person
   * switches that thread to Bypass: the calls already asking are the ones they
   * meant. Option pickers and held prompts are left alone.
   */
  allowPendingForThread: (threadId: string) => void
  /**
   * Answer, once, the approvals a chat is waiting on that its current
   * permission mode would not have asked about. For the moment a person
   * switches the chat's mode: Auto approve answers the safe calls, Bypass
   * answers all but option pickers and held prompts.
   */
  applyModeToPending: (threadId: string) => void
  /**
   * Replace the command a pending `bash` request will run, if it is allowed
   * once. A no-op for a stale request, another tool, or a blank command.
   */
  setEditedCommand: (
    toolCallId: string,
    requestId: string,
    command: string
  ) => void
  /** The edited input once, for the call that was allowed. */
  takeEditedInput: (toolCallId: string) => { command: string } | undefined
  /** Select an option of the request's `choice`. A no-op for a stale request. */
  chooseOption: (toolCallId: string, requestId: string, optionId: string) => void
  clearPendingForThread: (
    threadId: string,
    options?: { notify?: boolean }
  ) => void
  withdrawApproval: (requestId: string) => void
  /** Keep a prompt whose run was paused on screen, held under `label`. */
  holdApproval: (requestId: string, label: string) => void
  /** Drop the held prompts of a thread (its run resumed or is gone). */
  expireHeld: (threadId: string) => void
  /** Drop "Allow all temporarily" for a conversation that is gone. */
  forgetTemporaryGit: (threadId: string) => void
  takeRefusal: (toolCallId: string) => ApprovalRefusal | undefined
  /** The reason given with a deny, once; the model is told it. */
  takeRefusalReason: (toolCallId: string) => string | undefined
  takeApprovedFingerprint: (toolCallId: string) => string | undefined
  /**
   * Whether a person already allowed exactly these flagged lines for this
   * call on its card. Once: the record is dropped either way.
   */
  takeSecretAck: (
    toolCallId: string,
    findings: readonly SecretWriteFinding[]
  ) => boolean
}

/**
 * What a write's card needs to ask about a flagged line on its first card:
 * the findings and the arguments and diff with the flagged values masked.
 * Registered by the tool layer, which can reach the scanner.
 */
export type SecretWriteProbe = (
  toolName: string,
  input: unknown,
  threadId: string,
  preview: string | undefined
) => Promise<{
  findings: SecretWriteFinding[]
  shownInput: unknown
  preview?: string
} | null>

let secretWriteProbe: SecretWriteProbe | null = null

/** Set (or clear, with null) the scan a write's card runs before it is shown. */
export function setSecretWriteProbe(probe: SecretWriteProbe | null): void {
  secretWriteProbe = probe
}

/** The key a set of flagged lines is compared by: where and which rule. */
export function secretFindingsKey(
  findings: readonly SecretWriteFinding[]
): string {
  return findings
    .map((f) => `${f.file}:${f.line}:${f.rule}`)
    .sort()
    .join('|')
}

export { canTemporarilyAllowGit, cleanRefusalReason }
export { REFUSAL_REASON_MAX_CHARS } from '@/lib/approvalClassify'

let nextRequest = 0
const newRequestId = () => `req-${Date.now().toString(36)}-${++nextRequest}`

export function allApprovalRequests(state: {
  pending: Record<string, PendingApproval>
  queued: Record<string, PendingApproval[]>
}): PendingApproval[] {
  const out: PendingApproval[] = []
  for (const [id, head] of Object.entries(state.pending)) {
    out.push(head, ...(state.queued[id] ?? []))
  }
  return out
}

function without(
  s: Pick<ToolApprovalRequestsState, 'pending' | 'queued'>,
  entry: PendingApproval
): Pick<ToolApprovalRequestsState, 'pending' | 'queued'> {
  const id = entry.toolCallId
  const next = { ...s.pending }
  const waiting = (s.queued[id] ?? []).filter((e) => e !== entry)
  if (next[id] === entry) {
    const promoted = waiting.shift()
    if (promoted) next[id] = promoted
    else delete next[id]
  }
  const queued = { ...s.queued }
  if (waiting.length > 0) queued[id] = waiting
  else delete queued[id]
  return { pending: next, queued }
}

export const useToolApprovalRequests = create<ToolApprovalRequestsState>()(
  (set, get) => ({
    pending: {},
    queued: {},
    refusals: {},
    refusalReasons: {},
    editedInputs: {},
    approvedFingerprints: {},
    answeredByPrompt: {},
    bypassedCalls: {},
    allowedOnceCommands: {},
    temporaryGitThreads: {},
    secretAcks: {},

    requestApproval: (toolCallId, toolName, threadId, serverName, context) => {
      // A write with a line that looks like a secret says so on its first
      // card, with the value masked, instead of on a second card after
      // "Allow once". A scan that cannot run leaves the card as it was; the
      // write itself still asks before anything lands.
      if (
        (toolName === 'write' || toolName === 'edit') &&
        !serverName &&
        !context?.secret &&
        secretWriteProbe &&
        useToolApproval.getState().permissionModeFor(threadId) !== 'bypass' &&
        !context?.signal?.aborted
      ) {
        const probe = secretWriteProbe
        return probe(toolName, context?.input, threadId, context?.preview)
          .catch(() => null)
          .then((found) =>
            get().requestApproval(
              toolCallId,
              toolName,
              threadId,
              serverName,
              found && found.findings.length > 0
                ? {
                    ...context,
                    secret: found.findings,
                    shownInput: found.shownInput,
                    alwaysAsk: true,
                    taskContext: secretWriteReason(found.findings),
                    destructiveChecked: true,
                    ...(found.preview !== undefined
                      ? { preview: found.preview }
                      : {}),
                  }
                : { ...context, secret: [] }
            )
          )
      }
      if (serverName && context?.serverFingerprint === undefined) {
        return resolveServerFingerprint(serverName).then((fingerprint) =>
          get().requestApproval(toolCallId, toolName, threadId, serverName, {
            ...context,
            serverFingerprint: fingerprint ?? null,
          })
        )
      }
      const serverFingerprint = context?.serverFingerprint ?? undefined
      const signal = context?.signal
      const origin = context?.origin

      return new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
          set((s) => ({
            refusals: remember(s.refusals, [[toolCallId, 'cancelled']]),
          }))
          resolve(false)
          return
        }
        const settings = useToolApproval.getState()
        const permissionMode = settings.permissionModeFor(threadId)
        const approve = () => {
          if (serverName && serverFingerprint) {
            set((s) => ({
              approvedFingerprints: remember(s.approvedFingerprints, [
                [toolCallId, serverFingerprint],
              ]),
            }))
          }
          resolve(true)
        }
        if (serverName && serverFingerprint) {
          settings.noteServerFingerprint(serverName, serverFingerprint)
        }
        const destructive = context?.destructiveChecked
          ? null
          : bashDestructiveReason(toolName, context?.input, context)
        const selfApproval = !!serverName && isSelfApprovalTool(toolName)
        let alwaysAsk =
          ALWAYS_ASK_TOOLS.has(toolName) ||
          selfApproval ||
          context?.alwaysAsk === true ||
          destructive !== null
        let taskContext =
          context?.taskContext ??
          (destructive
            ? i18n.t('permissions:approvalText.destructive', {
                reason: destructive,
              })
            : selfApproval
              ? i18n.t('permissions:approvalText.selfApproval', {
                tool: toolName,
                server: serverName,
              })
              : undefined)

        if (
          permissionMode === 'auto-approve' &&
          sensitiveCall(toolName, serverName, context?.input)
        ) {
          alwaysAsk = true
          taskContext ??= i18n.t('permissions:approvalText.sensitive')
        }

        if (permissionMode === 'bypass') {
          context?.onDecision?.('allow-once')
          set((s) => ({
            bypassedCalls: remember(s.bypassedCalls, [[toolCallId, true]]),
          }))
          approve()
          return
        }

        // A standing "similar call" grant answers an ordinary prompt, never the
        // question about a secret: that is for this one write.
        const similar =
          !serverName && !context?.secret?.length
            ? similarToolCall(toolName, context?.input)
            : null
        if (similar && (
          settings.isSimilarCallApproved(similar.key) ||
          settings.isToolApproved(threadId, similar.key)
        )) {
          const limit = useAutoApproveLimit.getState().limit
          if (!noteAutoApproved(context?.autoApproveStreak ?? threadId, limit)) {
            approve()
            return
          }
          alwaysAsk = true
          taskContext = autoApprovePauseReason(limit)
          resetAutoApproveStreak(context?.autoApproveStreak ?? threadId)
        }

        if (permissionMode === 'auto-approve' && !alwaysAsk) {
          const streakKey = context?.autoApproveStreak ?? threadId
          const limit = useAutoApproveLimit.getState().limit
          if (!noteAutoApproved(streakKey, limit)) {
            approve()
            return
          }
          alwaysAsk = true
          taskContext = autoApprovePauseReason(limit)
          resetAutoApproveStreak(streakKey)
        }

        // A caller forces the prompt for every remote Git call, and this grant
        // exists to skip exactly that one. It never skips the prompts that are
        // about the tool itself (always-ask tools, self-approval, a destructive
        // command), and it counts toward the unattended-run limit under its
        // own key, because Cowork resets its own streak on every forced prompt.
        const temporaryGitKey =
          context?.autoApproveStreak ?? `git-temporary:${threadId}`
        const temporaryGitApproved =
          !(permissionMode === 'auto-approve' && alwaysAsk) &&
          !ALWAYS_ASK_TOOLS.has(toolName) &&
          !selfApproval &&
          destructive === null &&
          !!get().temporaryGitThreads[threadId] &&
          canTemporarilyAllowGit(
            toolName,
            context?.input,
            context?.threadIsEphemeral === true
          )
        if (temporaryGitApproved) {
          const limit = useAutoApproveLimit.getState().limit
          if (!noteAutoApproved(temporaryGitKey, limit)) {
            approve()
            return
          }
          alwaysAsk = true
          taskContext = autoApprovePauseReason(limit)
          resetAutoApproveStreak(temporaryGitKey)
        }

        const streakKey = context?.autoApproveStreak
        if (!alwaysAsk && streakKey !== undefined) {
          const wouldAutoApprove =
            (serverName && settings.allowAllMCPPermissions) ||
            useToolApproval
              .getState()
              .isToolApproved(threadId, toolName, serverName, serverFingerprint)
          if (wouldAutoApprove) {
            const limit = useAutoApproveLimit.getState().limit
            if (noteAutoApproved(streakKey, limit)) {
              alwaysAsk = true
              taskContext = autoApprovePauseReason(limit)
            }
          }
        }
        if (!alwaysAsk && serverName && settings.allowAllMCPPermissions) {
          approve()
          return
        }
        if (
          !alwaysAsk &&
          useToolApproval
            .getState()
            .isToolApproved(threadId, toolName, serverName, serverFingerprint)
        ) {
          approve()
          return
        }
        if (streakKey !== undefined) resetAutoApproveStreak(streakKey)
        const entry: PendingApproval = {
          requestId: newRequestId(),
          toolCallId,
          toolName,
          threadId,
          serverName,
          ...(context?.preview !== undefined
            ? { preview: context.preview }
            : {}),
          ...(context?.secret?.length ? { secret: context.secret } : {}),
          ...(context?.secret?.length && context.shownInput !== undefined
            ? { shownInput: context.shownInput }
            : {}),
          ...(origin ? { origin } : {}),
          ...(serverFingerprint ? { serverFingerprint } : {}),
          ...(context?.input !== undefined ? { input: context.input } : {}),
          ...(taskContext ? { taskContext } : {}),
          ...(context?.workspaceLabel
            ? { workspaceLabel: context.workspaceLabel }
            : {}),
          ...(context?.threadIsEphemeral ? { threadIsEphemeral: true } : {}),
          ...(alwaysAsk ? { alwaysAsk: true } : {}),
          ...(context?.conversationProgram
            ? { conversationProgram: context.conversationProgram }
            : {}),
          ...(context?.onDecision ? { onDecision: context.onDecision } : {}),
          ...(context?.choice
            ? { choice: context.choice, chosenId: context.choice.defaultId }
            : {}),
          requestedAt: Date.now(),
          // Drop the abort listener once answered, so a long-lived signal
          // does not keep every settled request's closure alive.
          resolve: (approved) => {
            signal?.removeEventListener('abort', onAbort)
            const flagged = context?.secret
            if (approved && flagged?.length) {
              set((s) => ({
                secretAcks: remember(s.secretAcks, [
                  [toolCallId, secretFindingsKey(flagged)],
                ]),
              }))
            }
            resolve(approved)
          },
        }
        const onAbort = () => {
          const label = context?.holdOnAbort?.() ?? null
          if (label) get().holdApproval(entry.requestId, label)
          else get().withdrawApproval(entry.requestId)
        }
        set((s) =>
          s.pending[toolCallId]
            ? {
                queued: {
                  ...s.queued,
                  [toolCallId]: [...(s.queued[toolCallId] ?? []), entry],
                },
              }
            : { pending: { ...s.pending, [toolCallId]: entry } }
        )
        signal?.addEventListener('abort', onAbort, { once: true })

        // The form for "Always": the folders and command prefixes the backend
        // would accept for this call. Asked after the card is up, so the prompt
        // is never held back by it; a card answered before it arrives keeps the
        // shape it had.
        const scopeRoot = context?.workspaceLabel
        if (
          !serverName &&
          !alwaysAsk &&
          !context?.choice &&
          SCOPABLE_TOOLS.has(toolName) &&
          isAbsolutePath(scopeRoot)
        ) {
          void approvalScopeOptions(scopeRoot, toolName, context?.input).then(
            (options) => {
              const choice = buildScopeChoice(options, toolName)
              if (!choice) return
              const attach = (e: PendingApproval): PendingApproval =>
                e.requestId === entry.requestId
                  ? {
                      ...e,
                      choice,
                      chosenId: choice.defaultId,
                      scopeForm: { root: scopeRoot, options },
                    }
                  : e
              set((s) => {
                const head = s.pending[toolCallId]
                const waiting = s.queued[toolCallId]
                return {
                  ...(head
                    ? { pending: { ...s.pending, [toolCallId]: attach(head) } }
                    : {}),
                  ...(waiting
                    ? {
                        queued: {
                          ...s.queued,
                          [toolCallId]: waiting.map(attach),
                        },
                      }
                    : {}),
                }
              })
            }
          )
        }
      })
    },

    forgetTemporaryGit: (threadId) => {
      resetAutoApproveStreak(`git-temporary:${threadId}`)
      if (!get().temporaryGitThreads[threadId]) return
      set((s) => {
        const next = { ...s.temporaryGitThreads }
        delete next[threadId]
        return { temporaryGitThreads: next }
      })
    },

    withdrawApproval: (requestId) => {
      const entry = allApprovalRequests(get()).find(
        (e) => e.requestId === requestId
      )
      if (!entry) return
      set((s) => ({
        ...without(s, entry),
        refusals: remember(s.refusals, [[entry.toolCallId, 'cancelled']]),
        // A withdrawn prompt was never answered: an edit typed into it is void.
        editedInputs: forget(s.editedInputs, [entry.toolCallId]),
      }))
      entry.resolve(false)
    },

    holdApproval: (requestId, label) => {
      const entry = allApprovalRequests(get()).find((e) => e.requestId === requestId)
      if (!entry || entry.held) return
      const held = (e: PendingApproval): PendingApproval =>
        e.requestId === requestId ? { ...e, held: label, resolve: () => {} } : e
      set((s) => ({
        pending: Object.fromEntries(Object.entries(s.pending).map(([k, e]) => [k, held(e)])),
        queued: Object.fromEntries(Object.entries(s.queued).map(([k, l]) => [k, l.map(held)])),
        refusals: remember(s.refusals, [[entry.toolCallId, 'cancelled']]),
        editedInputs: forget(s.editedInputs, [entry.toolCallId]),
      }))
      // The run is gone: it hears no at once and unwinds.
      entry.resolve(false)
    },

    expireHeld: (threadId) => {
      for (const e of allApprovalRequests(get())) {
        if (e.held && e.threadId === threadId) set((s) => without(s, e))
      }
    },

    chooseOption: (toolCallId, requestId, optionId) => {
      const apply = (e: PendingApproval): PendingApproval =>
        e.requestId === requestId &&
        e.choice?.options.some((o) => o.id === optionId)
          ? { ...e, chosenId: optionId }
          : e
      set((s) => {
        const head = s.pending[toolCallId]
        const waiting = s.queued[toolCallId]
        return {
          ...(head ? { pending: { ...s.pending, [toolCallId]: apply(head) } } : {}),
          ...(waiting
            ? { queued: { ...s.queued, [toolCallId]: waiting.map(apply) } }
            : {}),
        }
      })
    },

    applyModeToPending: (threadId) => {
      const mode = useToolApproval.getState().permissionModeFor(threadId)
      const { pending, queued } = get()
      const answered = [
        ...Object.values(pending),
        ...Object.values(queued).flat(),
      ].filter((e) => e.threadId === threadId && modeAnswersPending(mode, e))
      for (const entry of answered) {
        if (mode === 'bypass') {
          set((s) => ({
            bypassedCalls: remember(s.bypassedCalls, [[entry.toolCallId, true]]),
          }))
        }
        get().resolveApproval(entry.toolCallId, 'allow-once', entry.requestId)
      }
    },

    allowPendingForThread: (threadId) => {
      const { pending, queued } = get()
      const waiting = [
        ...Object.values(pending),
        ...Object.values(queued).flat(),
      ].filter((e) => e.threadId === threadId && !e.choice && !e.held)
      for (const entry of waiting) {
        get().resolveApproval(entry.toolCallId, 'allow-once', entry.requestId)
      }
    },

    resolveApproval: (toolCallId, decision, requestId, reason) => {
      const head = get().pending[toolCallId]
      const entry =
        requestId === undefined
          ? head
          : [head, ...(get().queued[toolCallId] ?? [])].find(
              (e) => e?.requestId === requestId
            )
      if (!entry) return
      // A held card's run is gone: only a deny clears it, and nothing is
      // granted or recorded for a run that can no longer use it.
      if (entry.held) {
        if (decision === 'deny') set((s) => without(s, entry))
        return
      }
      const refusalReason =
        decision === 'deny' ? cleanRefusalReason(reason) : undefined
      entry.onDecision?.(
        decision,
        entry.choice ? (entry.chosenId ?? entry.choice.defaultId) : undefined
      )
      const approval = useToolApproval.getState()
      const { serverName, serverFingerprint } = entry
      const temporaryGit =
        decision === 'allow-git-temporary' &&
        canTemporarilyAllowGit(
          entry.toolName,
          entry.input,
          entry.threadIsEphemeral === true
        )

      if (entry.scopeForm && decision === 'allow-always' && !serverName) {
        // "Always" with the form: as wide as the scope picked and no wider. The
        // backend checks the scope against this very call before it keeps it.
        const scope = scopeFromChoiceId(entry.chosenId, entry.scopeForm.options)
        if (scope) {
          void addScopedRule(
            entry.scopeForm.root,
            entry.toolName,
            entry.input,
            scope
          ).catch((error) =>
            toast.error(i18n.t('permissions:scopeForm.saveFailed'), {
              description: errorText(error),
            })
          )
        } else if (entry.chosenId === EVERYWHERE_CHOICE) {
          approval.approveToolEverywhere(entry.toolName)
        }
      } else if (temporaryGit) {
        // Intentionally transient; persisted grants are not changed.
      } else if (!serverName && similarToolCall(entry.toolName, entry.input) &&
        decision === 'allow-thread' && !entry.threadIsEphemeral
      ) {
        approval.approveToolForThread(entry.threadId, similarToolCall(entry.toolName, entry.input)!.key)
      } else if (!serverName && similarToolCall(entry.toolName, entry.input) &&
        decision === 'allow-always'
      ) {
        approval.approveSimilarCall(similarToolCall(entry.toolName, entry.input)!)
      } else if (
        ALWAYS_ASK_TOOLS.has(entry.toolName) ||
        (serverName && isSelfApprovalTool(entry.toolName)) ||
        entry.alwaysAsk
      ) {
        // Prompt-only request: no ordinary standing grant is recorded.
      } else if (decision === 'allow-thread') {
        if (!serverName) {
          approval.approveToolForThread(entry.threadId, entry.toolName)
        } else if (serverFingerprint) {
          approval.approveMcpToolForThread(
            entry.threadId,
            serverName,
            entry.toolName,
            serverFingerprint
          )
        }
      } else if (decision === 'allow-always') {
        if (serverName) {
          if (serverFingerprint) {
            approval.approveServer(serverName, serverFingerprint)
          }
          const mcp = getServiceHub().mcp()
          void fingerprintFor(mcp, serverName, serverFingerprint)
            .then((fingerprint) => {
              if (!fingerprint)
                throw new Error(`MCP server '${serverName}' has no known definition to trust`)
              return mcp.trustServer(serverName, fingerprint)
            })
            .catch((error) => {
              useToolApproval.getState().revokeServer(serverName)
              toast.error(i18n.t('permissions:toast.trustFailed'), {
                description: errorText(error),
              })
            })
        } else {
          approval.approveToolEverywhere(entry.toolName)
        }
      }
      // A command the person rewrote is theirs, not the model's: it is run
      // once and is never remembered as "allowed once before".
      const edited = get().editedInputs[toolCallId]
      const onceKey =
        decision === 'allow-once' && edited === undefined
          ? repeatCommandKey(entry.toolName, entry.input)
          : null
      set((s) => ({
        ...without(s, entry),
        // An edit only counts with "Allow once"; any other answer drops it.
        ...(decision !== 'allow-once' && s.editedInputs[toolCallId]
          ? {
              editedInputs: Object.fromEntries(
                Object.entries(s.editedInputs).filter(([id]) => id !== toolCallId)
              ),
            }
          : {}),
        ...(temporaryGit
          ? {
              temporaryGitThreads: remember(s.temporaryGitThreads, [
                [entry.threadId, true as const],
              ]),
            }
          : {}),
        ...(onceKey
          ? {
              allowedOnceCommands: {
                ...s.allowedOnceCommands,
                [entry.threadId]: rememberCommand(
                  s.allowedOnceCommands[entry.threadId],
                  onceKey
                ),
              },
            }
          : {}),
        ...(decision === 'deny'
          ? {
              refusals: remember(s.refusals, [[toolCallId, 'denied']]),
              ...(refusalReason
                ? {
                    refusalReasons: remember(s.refusalReasons, [
                      [toolCallId, refusalReason],
                    ]),
                  }
                : {}),
            }
          : {
              answeredByPrompt: remember(s.answeredByPrompt, [
                [toolCallId, true as const],
              ]),
            }),
        ...(decision !== 'deny' && serverName && serverFingerprint
          ? {
              approvedFingerprints: remember(s.approvedFingerprints, [
                [toolCallId, serverFingerprint],
              ]),
            }
          : {}),
      }))
      entry.resolve(decision !== 'deny')
    },

    clearPendingForThread: (threadId, options) => {
      const { pending, queued } = get()
      const stranded = [
        ...Object.values(pending),
        ...Object.values(queued).flat(),
      ].filter((entry) => entry.threadId === threadId)
      if (stranded.length === 0) return
      set((s) => {
        const next = { ...s.pending }
        for (const [id, entry] of Object.entries(next)) {
          if (entry.threadId === threadId) delete next[id]
        }
        const waiting: Record<string, PendingApproval[]> = {}
        for (const [id, list] of Object.entries(s.queued)) {
          const kept = list.filter((entry) => entry.threadId !== threadId)
          if (kept.length === 0) continue
          if (!next[id]) next[id] = kept.shift()!
          if (kept.length > 0) waiting[id] = kept
        }
        return {
          pending: next,
          queued: waiting,
          editedInputs: forget(
            s.editedInputs,
            stranded.map((entry) => entry.toolCallId)
          ),
          refusals: remember(
            s.refusals,
            stranded.map(
              (entry) =>
                [entry.toolCallId, 'cancelled'] as [string, ApprovalRefusal]
            )
          ),
        }
      })
      for (const entry of stranded) entry.resolve(false)
      if (options?.notify) {
        const names = [...new Set(stranded.map((e) => e.toolName))].join(', ')
        toast.warning(
          stranded.length === 1
            ? i18n.t('permissions:toast.cancelledOne', { names })
            : i18n.t('permissions:toast.cancelledMany', {
                count: stranded.length,
                names,
              }),
          { description: i18n.t('permissions:toast.cancelledDescription') }
        )
      }
    },

    takeSecretAck: (toolCallId, findings) => {
      const key = get().secretAcks[toolCallId]
      if (key === undefined) return false
      set((s) => ({ secretAcks: forget(s.secretAcks, [toolCallId]) }))
      return key === secretFindingsKey(findings)
    },

    takeRefusal: (toolCallId) => {
      const why = get().refusals[toolCallId]
      if (why) {
        set((s) => {
          const next = { ...s.refusals }
          delete next[toolCallId]
          return { refusals: next }
        })
      }
      return why
    },

    setEditedCommand: (toolCallId, requestId, command) => {
      const head = get().pending[toolCallId]
      const entry = [head, ...(get().queued[toolCallId] ?? [])].find(
        (e) => e?.requestId === requestId
      )
      if (!entry || !commandEditable(entry)) return
      // eslint-disable-next-line no-control-regex
      const edited = command.replace(/\u0000/g, '').trim()
      set((s) => {
        // Bounded like the refusals, in case a caller never takes its edit.
        return {
          editedInputs: edited
            ? remember(s.editedInputs, [[toolCallId, { command: edited }]])
            : forget(s.editedInputs, [toolCallId]),
        }
      })
    },

    takeEditedInput: (toolCallId) => {
      const edited = get().editedInputs[toolCallId]
      if (edited) {
        set((s) => {
          const next = { ...s.editedInputs }
          delete next[toolCallId]
          return { editedInputs: next }
        })
      }
      return edited
    },

    takeRefusalReason: (toolCallId) => {
      const why = get().refusalReasons[toolCallId]
      if (why) {
        set((s) => {
          const next = { ...s.refusalReasons }
          delete next[toolCallId]
          return { refusalReasons: next }
        })
      }
      return why
    },

    takeApprovedFingerprint: (toolCallId) => {
      const fingerprint = get().approvedFingerprints[toolCallId]
      if (fingerprint) {
        set((s) => {
          const next = { ...s.approvedFingerprints }
          delete next[toolCallId]
          return { approvedFingerprints: next }
        })
      }
      return fingerprint
    },
  })
)

export function selectPendingApprovalCount(
  state: Pick<ToolApprovalRequestsState, 'pending'> &
    Partial<Pick<ToolApprovalRequestsState, 'queued'>>,
  threadId?: string
): number {
  const entries = allApprovalRequests({
    pending: state.pending,
    queued: state.queued ?? {},
  })
  return threadId === undefined
    ? entries.length
    : entries.filter((entry) => entry.threadId === threadId).length
}

export function usePendingApprovalCount(threadId?: string): number {
  return useToolApprovalRequests((s) => selectPendingApprovalCount(s, threadId))
}

export function wasCommandAllowedOnce(
  state: Pick<ToolApprovalRequestsState, 'allowedOnceCommands'>,
  threadId: string,
  toolName: string,
  input: unknown
): boolean {
  const key = repeatCommandKey(toolName, input)
  return key !== null && !!state.allowedOnceCommands[threadId]?.includes(key)
}

export function approvalSourceFor(
  toolCallId: string
): 'prompted' | 'auto' | 'bypass' {
  const state = useToolApprovalRequests.getState()
  if (state.bypassedCalls[toolCallId]) return 'bypass'
  return state.answeredByPrompt[toolCallId] ? 'prompted' : 'auto'
}
