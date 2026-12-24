import { jsonSchema, type LanguageModel, type Tool } from 'ai'
import { directEditAuthorize } from '@janhq/tauri-plugin-agent-tools-api'
import { getAgentToolSchemas } from '@/lib/agentTools'
import { dispatchCoworkTool, type DispatchContext } from '@/lib/coworkDispatch'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'
import { getServiceHub } from '@/hooks/useServiceHub'
import { chatDelegationEnabled } from '@/lib/chatDelegation'
import { createSurfaceDelegation } from '@/lib/surfaceDelegation'
import { isReadOnly } from '@/lib/coworkMode'
import { GIT_TOOL_NAME } from '@/lib/gitTool'
import { applyTodoOp, renderTodoResult } from '@/lib/coworkTodo'
import type { TodoList } from '@/types/coworkSession'
import { grantSessionId, type RoomToolActivity, type RoomToolContext } from './callError'
import { withheld } from './toolCatalog'
import { DEFAULT_ROOM_PERMISSION_MODE } from './permissionMode'

/**
 * Each participant's plan, per room, kept for the app's lifetime so a plan
 * made on one turn is still there on the next. Memory only: a plan is working
 * state for the participant, not part of the room's record.
 */
const roomTodos = new Map<string, TodoList>()
const todoKey = (roomId: string, owner: string) => `${roomId}:${owner}`

/**
 * A participant's current plan in a room, if it made one. `owner` is the
 * participant's id (its name only when no id was given), so two participants
 * sharing a name keep separate plans.
 */
export function roomTodoList(roomId: string, owner: string): TodoList | undefined {
  return roomTodos.get(todoKey(roomId, owner))
}

/** Drop every participant's plan for a room that was deleted or cleared. */
export function forgetRoomTodos(roomId: string): void {
  const prefix = `${roomId}:`
  for (const key of [...roomTodos.keys()]) if (key.startsWith(prefix)) roomTodos.delete(key)
}

/** Steps a subagent a participant starts may take. Rooms are bounded, and a
 * turn that delegates is one participant's single reply. */
export const ROOM_CHILD_MAX_STEPS = 10

/**
 * What a Room participant needs to hand a job to a subagent: the model it is
 * speaking with, and a way to charge the room for what the child used.
 */
export type RoomDelegation = {
  model: () => LanguageModel | null | undefined
  modelId: string
  providerId: string
  /** The participant's window, when it is known. */
  window: number | null
  providerOptions: () => Record<string, never> | undefined
  /** The turn this child belongs to, so its records are grouped with it. */
  turnId: string
  onUsage: (usage: {
    total_tokens?: number
    prompt_tokens?: number
    completion_tokens?: number
  } | null) => void
}

/** Output kept for the transcript's advanced view, as for the other tools. */
const OUTPUT_CAP = 4000


const refused = (what: string) => async () => ({
  output: `${what} is not available in a room.`,
  isError: true,
})

/**
 * The folder tools of a participant who works like a Cowork agent: shell, git,
 * file tools, skills and plugins, all through the Cowork dispatcher, so the
 * same permission policy applies.
 *
 * The participant runs in the room's Cowork mode (Ask unless chosen
 * otherwise): in Ask a call that changes something or runs a command waits for
 * the user to allow it, through the same approval prompt, with the same saved
 * rules and the same pause after a long streak of auto-approved calls; Review
 * refuses every change; Auto and Bypass do not ask. Anything the prompt cannot
 * reach is refused.
 */
export async function buildFullFolderTools(
  ctx: RoomToolContext,
  onActivity?: (a: RoomToolActivity) => void,
  delegation?: RoomDelegation
): Promise<Record<string, Tool>> {
  const folder = ctx.folder
  if (!folder) return {}
  const extras = ctx.extraFolders ?? []

  // A write grant for the attached folders, so a call the user allows can write.
  // Without one the participant still reads and runs sandboxed commands.
  let writeGrant: string | undefined
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (dataFolder) {
      writeGrant = extras.length
        ? await directEditAuthorize(dataFolder, grantSessionId(ctx), folder, extras)
        : await directEditAuthorize(dataFolder, grantSessionId(ctx), folder)
    }
  } catch {
    // No grant: reads and commands still work, writes are refused by the gate.
  }

  const who = ctx.participantName ?? 'A participant'
  // The participant's own mode, else the room's, else Ask: Cowork's four modes
  // through the same dispatcher, so the same policy applies. Only who is asked
  // changes; the folders and the write grant below bound every mode.
  const mode = ctx.permissionMode ?? DEFAULT_ROOM_PERMISSION_MODE
  const dispatchContext: DispatchContext = {
    // The session the write grant was issued to: the backend resolves a grant
    // only for the thread that holds it, so a different id here reads as no grant.
    sessionId: grantSessionId(ctx),
    // Prompts sit under the room, not under the per-participant grant id.
    approvalThreadId: ctx.roomId,
    activity: { session: ctx.roomId, run: ctx.roomId, agent: who, project: folder },
    readOnlyFolder: folder,
    extraFolders: extras,
    mode,
    webSearch: useWebSearchConfig.getState().webSearchEnabled,
    access: writeGrant ? 'edit-folder' : 'review-only',
    editConsent: { sessionId: grantSessionId(ctx), folder },
    accessCapability: { managedWorktree: false, directEdit: Boolean(writeGrant) },
    writeGrant,
    bindingIntact: () => true,
    // The same todo tool as Cowork, one list per participant: it changes
    // nothing outside the plan, so it needs no approval.
    onTodo: async (input) => {
      const key = todoKey(ctx.roomId, ctx.participantId ?? who)
      const result = applyTodoOp(roomTodos.get(key), input)
      if (result.error) return { output: `ERROR: ${result.error}`, isError: true }
      roomTodos.set(key, result.list)
      return { output: renderTodoResult(result.list) }
    },
    onAsk: refused('Asking the user a question'),
    onTask: refused('A subagent'),
    onApprove: (callId, toolName, input, preview, signal, forced) =>
      useToolApprovalRequests.getState().requestApproval(callId, toolName, ctx.roomId, undefined, {
        input,
        ...(forced
          ? {
              alwaysAsk: true,
              taskContext: forced.reason,
              conversationProgram: forced.conversationProgram,
              onDecision: forced.onDecision,
            }
          : {}),
        workspaceLabel: folder,
        preview,
        origin: who,
        signal: signal ?? ctx.signal,
        // A pause keeps the card on screen, held; it can then only be denied
        // or expire when the room resumes.
        ...(ctx.holdLabel ? { holdOnAbort: ctx.holdLabel } : {}),
      }),
  }

  const tools: Record<string, Tool> = {}
  for (const schema of await getAgentToolSchemas(folder, undefined, 'thread')) {
    const name = schema.function.name
    if (withheld(name)) continue
    tools[name] = {
      description: schema.function.description,
      inputSchema: jsonSchema(schema.function.parameters as Record<string, unknown>),
      execute: async (input: unknown, options?: { toolCallId?: string; abortSignal?: AbortSignal }) => {
        // Timed here: these calls report only when they settle, so the room's
        // running-to-settled timer never sees them start.
        const t0 = Date.now()
        const outcome = await dispatchCoworkTool(
          {
            toolCallId: options?.toolCallId ?? `${ctx.roomId}:${name}:${Date.now()}`,
            toolName: name,
            input,
          },
          dispatchContext,
          options?.abortSignal ?? ctx.signal
        )
        const output = outcome.isError ? `ERROR: ${outcome.output}` : outcome.output
        onActivity?.({
          name,
          ok: !outcome.isError,
          ms: Date.now() - t0,
          args: input,
          output: output.length > OUTPUT_CAP ? `${output.slice(0, OUTPUT_CAP)}\n… (truncated)` : output,
        })
        return output
      },
    } as Tool
  }

  // A participant with full access may hand a job to a subagent. Offered only
  // when the room can still pay for it, and only the foreground `task`: a Room
  // turn is one bounded reply, so there is nothing to run on beside it. The
  // child works in the room's folder under the same Ask-mode gate, is held to
  // the tokens the room has left, and its use is charged to the room.
  // Not in Review: a subagent's own commands would run outside its read-only promise.
  if (
    delegation &&
    !isReadOnly(mode) &&
    chatDelegationEnabled() &&
    (ctx.tokenBudget ?? Infinity) > 0
  ) {
    const remaining = ctx.tokenBudget
    const room = await createSurfaceDelegation({
      id: ctx.roomId,
      runId: () => `room:${ctx.roomId}:${delegation.turnId}`,
      title: ctx.participantName ?? 'Room',
      folders: [folder, ...extras],
      model: delegation.model,
      modelId: delegation.modelId,
      providerId: delegation.providerId,
      window: () => delegation.window,
      providerOptions: delegation.providerOptions as never,
      signal: ctx.signal ?? new AbortController().signal,
      asker: who,
      background: false,
      scope: 'session',
      parentHoldsGit: !ctx.disabledTools?.includes(GIT_TOOL_NAME),
      maxSteps: ROOM_CHILD_MAX_STEPS,
      tokenLimit: remaining === undefined ? undefined : () => remaining,
      onUsage: delegation.onUsage,
    })
    const task = room.tools.task
    if (task) {
      tools.task = {
        ...task,
        execute: async (
          input: unknown,
          options?: { toolCallId?: string; abortSignal?: AbortSignal }
        ) => {
          const t0 = Date.now()
          const outcome = await room.run(
            {
              toolCallId: options?.toolCallId ?? `${ctx.roomId}:task:${Date.now()}`,
              toolName: 'task',
              input,
            },
            options?.abortSignal ?? ctx.signal
          )
          const output = outcome.isError ? `ERROR: ${outcome.output}` : outcome.output
          onActivity?.({
            name: 'task',
            ok: !outcome.isError,
            ms: Date.now() - t0,
            args: input,
            output: output.length > OUTPUT_CAP ? `${output.slice(0, OUTPUT_CAP)}\n… (truncated)` : output,
          })
          return output
        },
      } as Tool
    }
  }
  return tools
}
