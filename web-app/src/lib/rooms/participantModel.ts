/**
 * The participant model adapter: one streamed reply from one model.
 *
 * It resolves the provider through Flint's provider store and ModelFactory and
 * streams with `streamText`. It never touches `useAppState`, the chat
 * transport or any tool/approval store, and it advertises no tools. Only text
 * deltas become the reply; reasoning is never collected.
 */
import { extractModelSamplingDefaults } from '@/lib/custom-chat-transport'
import {
  streamText,
  stepCountIs,
  InvalidToolInputError,
  type LanguageModel,
  type ModelMessage,
  type Tool,
} from 'ai'
import { recoverToolArgs } from '@/lib/toolCallRepair'
import { ModelFactory } from '@/lib/model-factory'
import { isAcpProvider } from '@/lib/acp/acpAgents'
import { isAbortLike } from '@/lib/coworkRunner'
import { notifyToolBatch } from '@/lib/agentTools'
import { patientFor, reviving } from '@/lib/model/patientFor'
import { listening, RUN_PATIENCE_MS } from '@/lib/model/patientModel'
import { mostTools } from '@/lib/model/refusedDefinitions'
import { unloadLlamaModel } from '@janhq/tauri-plugin-llamacpp-api'
import { defaultProviderLookup, type ProviderLookup } from './availability'
import { buildRoomTools, roomMcpServerOf } from './roomTools'
import { useMCPServers } from '@/hooks/useMCPServers'
import {
  MCP_FIND_TOOLS_NAME,
  budgetMcpTools,
  mcpUnlocked,
  resetMcpDeck,
  runMcpFindTools,
} from '@/lib/mcp-orchestrator/tool-budget'
import { applyToolBudget, dropDisabledTools, resolveToolBudget } from './toolBudget'
import type { RoomBudgetHit } from './types'
import { buildParticipantReasoningRequest } from './participantReasoning'
import { NO_ROOM_NOTICE, estimateToolTokens, guardStepMessages } from './stepContext'
import {
  RoomCallError,
  cleanErrorMessage,
  isSlotBusyMessage,
  toRoomCallError,
  type RoomToolActivity,
  type StreamReplyInput,
  type StreamReplyResult,
} from './callError'

const OUT_OF_STEPS_NOTICE =
  'You have used all your tool steps for this turn. Do not call any more tools: write your reply now, saying what you did, what is still open, and who should act next.'

export type {
  StreamReply,
  StreamReplyInput,
  StreamReplyResult,
} from './callError'
export { RoomCallError, toRoomCallError } from './callError'

type CreateModel = (
  modelId: string,
  provider: ModelProvider,
  parameters?: Record<string, unknown>
) => Promise<LanguageModel>

/**
 * Race model creation (a local load can block for minutes) against the abort
 * signal. Mirrors `createModelOrAbort` in the chat transport, including the
 * best-effort unload of a still-loading local model.
 */
export function createModelOrAbort(
  model: { provider: string; id: string },
  provider: ModelProvider,
  signal: AbortSignal,
  create: CreateModel = (id, p, params) => ModelFactory.createModel(id, p, params),
  parameters: Record<string, unknown> = {}
): Promise<LanguageModel> {
  const modelPromise = create(model.id, provider, parameters)
  return new Promise<LanguageModel>((resolve, reject) => {
    const onAbort = () => {
      if (model.provider === 'llamacpp') {
        unloadLlamaModel(model.id).catch(() => {
          // Best effort: the model may not have started loading.
        })
      }
      const err = new Error('Aborted')
      err.name = 'AbortError'
      reject(err)
    }
    if (signal.aborted) {
      modelPromise.catch(() => {})
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    modelPromise
      .then((m) => {
        signal.removeEventListener('abort', onAbort)
        resolve(m)
      })
      .catch((error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
  })
}

export type ParticipantModelDeps = {
  /** Reports a finished tool batch to the room's hooks. Defaults to the shared helper. */
  notifyBatch?: (roomId: string, toolNames: string[]) => void
  lookup?: ProviderLookup
  createModel?: CreateModel
  streamText?: typeof streamText
}

export async function streamParticipantReply(
  input: StreamReplyInput,
  deps: ParticipantModelDeps = {}
): Promise<StreamReplyResult> {
  const lookup = deps.lookup ?? defaultProviderLookup
  // An external agent answers on its own, with its own tools.
  if (isAcpProvider(input.model.provider)) {
    return (await import('./participantAgent')).streamAgentReply(input, { lookup })
  }
  const stream = deps.streamText ?? streamText
  const budget = resolveToolBudget(
    input.toolContext?.budget,
    input.toolContext?.budgetAccess ?? input.toolContext?.access ?? 'read'
  )
  const maxSteps = budget.maxSteps
  let budgetHit: RoomBudgetHit | undefined
  const provider = lookup(input.model.provider)
  if (!provider) {
    throw new RoomCallError(
      'unavailable',
      'provider-missing',
      `The provider "${input.model.provider}" is not configured in Flint.`
    )
  }

  // The participant's own reasoning setting, mapped per provider exactly as
  // chat maps it. Nothing is added for a participant left at the default.
  const reasoning = await buildParticipantReasoningRequest(
    input.model.provider,
    provider.models?.find((m) => m.id === input.model.id),
    input.model.id,
    input.reasoning,
    input.maxOutputTokens
  )

  // The sampling set on the model itself (its sidebar), which a chat with it
  // sends and a room did not: the floor under the assistant's and the
  // participant's own.
  const modelSampling = extractModelSamplingDefaults(
    provider.models?.find((m) => m.id === input.model.id)
  )

  const load = (signal: AbortSignal = input.signal) =>
    createModelOrAbort(
      input.model,
      provider,
      signal,
      deps.createModel,
      // The model's own sampling, then the assistant's; the participant's own
      // reasoning setting wins where they overlap.
      { ...modelSampling, ...(input.sampling ?? {}), ...(reasoning.params ?? {}) }
    )
  let languageModel: LanguageModel
  try {
    languageModel = patientFor(await load(), provider, {
      forMs: input.patienceMs ?? RUN_PATIENCE_MS,
      revive: reviving(input.model.id, provider, load),
    })
  } catch (e) {
    if (isAbortLike(e, input.signal)) throw toRoomCallError(e, input.signal)
    // Every slot of the local engine is taken: a wait, never a load failure.
    if (isSlotBusyMessage(cleanErrorMessage(e))) {
      throw new RoomCallError('busy', 'busy', cleanErrorMessage(e))
    }
    throw new RoomCallError('load-failed', 'load-failed', cleanErrorMessage(e))
  }

  let text = ''
  let reasoningText = ''
  let streamError: unknown = null
  // What the subagents this turn started used; charged to the room below.
  const childUsage = { input: 0, output: 0 }
  const contextWindow = input.contextBudget?.window ?? 0
  // Read-only tools for this turn, when the participant may use them. Absent
  // means the historical behaviour: a single text-only reply, no tools.
  const toolActivity: RoomToolActivity[] = []
  let tools: Record<string, Tool> | undefined
  if (input.toolContext) {
    tools = await buildRoomTools(
      { ...input.toolContext, signal: input.signal },
      (a) => {
        // A call that has only started is reported for the live view, and is
        // kept only once it returns.
        if (!a.running) toolActivity.push(a)
        input.onToolActivity?.(a)
      },
      {
        model: () => languageModel,
        modelId: input.model.id,
        providerId: input.model.provider,
        window: contextWindow || null,
        providerOptions: () => reasoning.providerOptions as never,
        turnId: `${Date.now()}`,
        onUsage: (u) => {
          childUsage.input += u?.prompt_tokens ?? 0
          childUsage.output += u?.completion_tokens ?? 0
          // A provider that reports only a total still charges the room.
          if (u && u.prompt_tokens === undefined && u.completion_tokens === undefined) {
            childUsage.output += u.total_tokens ?? 0
          }
        },
      }
    )
    // The user's picker only narrows; the budget wraps what is left.
    tools = applyToolBudget(dropDisabledTools(tools, input.toolContext.disabledTools), budget, (h) => {
      budgetHit ??= h
    })
    if (Object.keys(tools).length === 0) tools = undefined
  }
  // MCP tools past a share of the window wait behind `mcp_find_tools`; the
  // SDK's `activeTools` decides what each step sends, so a found tool is
  // offered from the next step without rebuilding the set.
  let mcpDeckKey: string | undefined
  let activeToolNames: (() => string[]) | undefined
  if (tools) {
    const most = mostTools(provider, input.model.id)
    const key = `room:${input.model.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const sent = budgetMcpTools(
      tools,
      roomMcpServerOf,
      key,
      contextWindow,
      input.messages,
      useMCPServers.getState().settings.enableSmartToolRouting,
      most
    )
    const finder = sent[MCP_FIND_TOOLS_NAME]
    if (finder) {
      mcpDeckKey = key
      tools = {
        ...tools,
        [MCP_FIND_TOOLS_NAME]: {
          ...finder,
          execute: async (i: unknown) => runMcpFindTools(key, i).output,
        } as Tool,
      }
      // Tools the model asked for take the place of others where there is no more.
      const base = Object.keys(sent).sort(
        (a, b) => Number(!!roomMcpServerOf(a)) - Number(!!roomMcpServerOf(b))
      )
      const own = base.filter((name) => !roomMcpServerOf(name))
      activeToolNames = () =>
        [...new Set([...own, ...mcpUnlocked(key), ...base])].slice(0, most)
    } else {
      resetMcpDeck(key)
    }
  }
  const toolTokens = estimateToolTokens(
    tools && activeToolNames
      ? Object.fromEntries(activeToolNames().map((n) => [n, tools![n]]))
      : tools
  )
  try {
    const result = stream({
      model: listening(languageModel, { onWait: input.onWait, wantsWords: true }),
      // The model waits for its server itself.
      maxRetries: 0,
      system: input.system,
      messages: input.messages,
      maxOutputTokens: input.maxOutputTokens,
      abortSignal: input.signal,
      ...(reasoning.providerOptions
        ? { providerOptions: reasoning.providerOptions }
        : {}),
      // Read-only built-in tools, executed by the SDK's own loop, bounded so a
      // turn cannot spin. Absent unless the room has a folder and the
      // participant has tool access.
      ...(tools
        ? {
            tools,
            stopWhen: stepCountIs(maxSteps),
            prepareStep: ({
              stepNumber,
              messages: stepMessages,
              steps,
            }: {
              stepNumber: number
              messages?: ModelMessage[]
              steps?: Array<{ usage?: { inputTokens?: number; outputTokens?: number } }>
            }) => {
              const lastStep = steps?.[steps.length - 1]
              // Every tool result is added to the next request, and the request
              // is not looked at between steps by anything else: keep it inside
              // the window here, clearing old output and, failing that, ending
              // the tool loop with a written reply.
              const guard =
                contextWindow > 0 && stepNumber > 0 && Array.isArray(stepMessages)
                  ? guardStepMessages({
                      messages: stepMessages,
                      system: input.system,
                      toolTokens,
                      window: contextWindow,
                      maxOutputTokens: input.maxOutputTokens,
                      lastRequestTokens:
                        typeof lastStep?.usage?.inputTokens === 'number'
                          ? lastStep.usage.inputTokens + (lastStep.usage.outputTokens ?? 0)
                          : undefined,
                    })
                  : null
              const outOfSteps = stepNumber >= maxSteps - 1
              if (outOfSteps) budgetHit ??= 'steps'
              const outOfRoom = guard?.finish === true
              const trimmed = guard && (guard.cleared > 0 || guard.clipped > 0)
              const activeTools = activeToolNames?.()
              if (!outOfSteps && !outOfRoom && !trimmed && !activeTools) return undefined
              return {
                ...(activeTools ? { activeTools } : {}),
                ...(trimmed ? { messages: guard.messages } : {}),
                // The last step is for writing. A turn that used every step on
                // tool calls ended with no reply at all, so the moderator saw
                // nothing and chose the same speaker again until the
                // consecutive-turn limit.
                ...(outOfSteps || outOfRoom
                  ? {
                      toolChoice: 'none' as const,
                      system: `${input.system}

${outOfSteps ? OUT_OF_STEPS_NOTICE : NO_ROOM_NOTICE}`,
                    }
                  : {}),
              }
            },
            // Salvage a tool call whose arguments the model emitted with trailing
            // junk after valid JSON (e.g. `{"path":"…"}}`), which the SDK's strict
            // parse rejects. Recover the first complete object rather than fail the
            // turn -- the same recovery Cowork does on its own tool path.
            experimental_repairToolCall: async ({ toolCall, error }) => {
              if (!InvalidToolInputError.isInstance(error)) return null
              const fixed = recoverToolArgs(toolCall.input)
              return fixed ? { ...toolCall, input: JSON.stringify(fixed) } : null
            },
          }
        : {}),
      // A step's tool calls have their results once the step finishes; the
      // room's hooks hear of it without the turn waiting on them.
      ...(tools && input.toolContext
        ? {
            onStepFinish: (step: { toolCalls?: Array<{ toolName: string }> }) => {
              const names = (step.toolCalls ?? []).map((c) => c.toolName)
              if (names.length === 0) return
              try {
                (deps.notifyBatch ?? notifyToolBatch)(input.toolContext!.roomId, names)
              } catch {
                // Observing a batch must never fail the turn.
              }
            },
          }
        : {}),
      onError: ({ error }) => {
        streamError = error
      },
    })
    for await (const part of result.fullStream) {
      if (
        part.type === 'text-delta' ||
        part.type === 'reasoning-delta' ||
        part.type === 'tool-input-delta'
      ) {
        input.onStreamActivity?.()
      }
      if (part.type === 'text-delta') {
        if (!part.text) continue
        text += part.text
        input.onText(part.text)
      } else if (part.type === 'error') {
        throw part.error
      } else if (part.type === 'abort') {
        const err = new Error('Aborted')
        err.name = 'AbortError'
        throw err
      }
      // Thinking is not part of the reply; it is kept only to show when the
      // turn wrote no answer.
      else if (part.type === 'reasoning-delta' && part.text) {
        reasoningText += part.text
      }
    }
    if (streamError) throw streamError
    let usage: StreamReplyResult['usage']
    try {
      const u = await result.totalUsage
      usage = { inputTokens: u?.inputTokens, outputTokens: u?.outputTokens }
      // A turn that uses tools is many model calls, each sent the whole
      // conversation again, and the total adds that conversation up once per
      // call: one 39-call turn counted 520,000 input tokens against a 600,000
      // room budget while writing 4,700. What the room should be charged for is
      // the conversation as the turn saw it (its largest call) plus all that was
      // written, so input is the largest single call, not the sum.
      try {
        const steps = (await result.steps) ?? []
        const widest = Math.max(
          0,
          ...steps.map((st) => (typeof st.usage?.inputTokens === 'number' ? st.usage.inputTokens : 0))
        )
        if (steps.length > 1 && widest > 0 && typeof usage.inputTokens === 'number') {
          usage = { ...usage, inputTokens: Math.min(usage.inputTokens, widest) }
        }
      } catch {
        // No per-call figures: the total stands.
      }
    } catch {
      usage = undefined
    }
    // The room pays for its participants' subagents as well as their own calls.
    if (childUsage.input + childUsage.output > 0) {
      usage = {
        inputTokens: (usage?.inputTokens ?? 0) + childUsage.input,
        outputTokens: (usage?.outputTokens ?? 0) + childUsage.output,
      }
    }
    let finishReason = 'stop'
    try {
      finishReason = String(await result.finishReason)
    } catch {
      // keep the default
    }
    return {
      text,
      usage,
      finishReason,
      ...(reasoningText.trim() ? { reasoning: reasoningText } : {}),
      toolActivity: toolActivity.length ? toolActivity : undefined,
      ...(budgetHit ? { budgetHit } : {}),
    }
  } catch (e) {
    throw toRoomCallError(e, input.signal)
  } finally {
    if (mcpDeckKey) resetMcpDeck(mcpDeckKey)
  }
}
