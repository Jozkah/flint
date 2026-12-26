/**
 * A room participant answered by an external agent (ACP) instead of a model.
 *
 * The agent keeps one session per room and participant, so each turn sends it
 * only what was said since its own last reply; a fresh session gets the
 * room's instructions and the discussion so far as context. Calls with no
 * participant (a summary of older messages) run in a session of their own,
 * closed afterwards. The agent runs its own tools: they are reported as the
 * participant's tool activity, and its permission questions go to the room's
 * approval card, or are granted without asking in Auto and Bypass.
 */
import type { UIMessageChunk } from 'ai'
import { invoke } from '@tauri-apps/api/core'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { acpStream, tauriAcpBackend, type AcpBackend } from '@/lib/acp/acpStream'
import type { AcpEvent } from '@/lib/acp/acpChunks'
import { rememberAcpReport } from '@/lib/acp/acpAgents'
import { optionForAnswer } from '@/lib/acp/acpChatRun'
import { defaultProviderLookup, type ProviderLookup } from './availability'
import { RoomCallError, toRoomCallError, type StreamReplyInput, type StreamReplyResult } from './callError'
import type { PromptMessage } from './context'
import { SteppedText } from './steppedText'
import type { RoomToolActivity } from './types'

type PermissionEvent = Extract<AcpEvent, { type: 'permission' }>

export type ParticipantAgentDeps = {
  lookup?: ProviderLookup
  backend?: AcpBackend
  /** Ask about one permission; resolves true to allow. */
  ask?: (event: PermissionEvent, input: StreamReplyInput) => Promise<boolean>
  close?: (key: string) => Promise<unknown>
  newId?: () => string
}

/** The agent's conversation for a participant, or null for a one-off call. */
export function agentKeyFor(input: Pick<StreamReplyInput, 'toolContext'>): string | null {
  const ctx = input.toolContext
  return ctx?.participantId ? `room:${ctx.roomId}:${ctx.participantId}` : null
}

/**
 * What to send: the messages after the agent's own last reply, and everything
 * before them (with the room's instructions) for a session that starts fresh.
 */
export function splitForAgent(
  system: string,
  messages: PromptMessage[]
): { text: string; history: string } {
  let last = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      last = i
      break
    }
  }
  const text = messages
    .slice(last + 1)
    .map((m) => m.content)
    .join('\n\n')
  const earlier = messages
    .slice(0, last + 1)
    .map((m) => `${m.role === 'assistant' ? 'You' : 'Room'}: ${m.content}`)
  const history = [
    system.trim() ? `Your instructions in this room:\n${system.trim()}` : '',
    ...earlier,
  ]
    .filter(Boolean)
    .join('\n\n')
  return { text, history }
}

/** Whether the turn grants the agent's permissions without asking. */
export const roomAgentAutoAllow = (input: Pick<StreamReplyInput, 'toolContext'>): boolean => {
  const mode = input.toolContext?.permissionMode
  return mode === 'auto' || mode === 'bypass'
}

/** The room's approval card, raised by the speaking participant. */
function askOnRoomCard(event: PermissionEvent, input: StreamReplyInput): Promise<boolean> {
  const ctx = input.toolContext
  if (!ctx) return Promise.resolve(false)
  return useToolApprovalRequests.getState().requestApproval(
    event.toolCallId ?? event.requestId,
    'acp_permission',
    ctx.roomId,
    undefined,
    {
      input: event.input ?? { title: event.title },
      alwaysAsk: true,
      taskContext: event.title,
      ...(ctx.folder ? { workspaceLabel: ctx.folder } : {}),
      ...(ctx.participantName ? { origin: ctx.participantName } : {}),
      signal: input.signal,
      ...(ctx.holdLabel ? { holdOnAbort: ctx.holdLabel } : {}),
    }
  )
}

const outputText = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value ?? '')

export async function streamAgentReply(
  input: StreamReplyInput,
  deps: ParticipantAgentDeps = {}
): Promise<StreamReplyResult> {
  const lookup = deps.lookup ?? defaultProviderLookup
  const agentModel = lookup(input.model.provider)?.models?.find((m) => m.id === input.model.id)
  if (!agentModel?.acp) {
    throw new RoomCallError(
      'unavailable',
      'provider-missing',
      `The agent "${input.model.id}" is not registered in Flint.`
    )
  }
  const key = agentKeyFor(input)
  const callKey = key ?? `room-call:${(deps.newId ?? (() => crypto.randomUUID()))()}`
  const { text, history } = splitForAgent(input.system, input.messages)
  const ask = deps.ask ?? askOnRoomCard
  const backend = deps.backend ?? tauriAcpBackend

  const stream = acpStream(
    {
      key: callKey,
      agent: agentModel.acp,
      cwd: input.toolContext?.folder ?? null,
      text,
      history,
      sessionVars: input.toolContext?.mcpVariables,
      autoAllow: roomAgentAutoAllow(input),
      abortSignal: input.signal,
      onPermission: async (event) =>
        optionForAnswer(event.options, await ask(event, input).catch(() => false)),
      onReport: (report) => rememberAcpReport(agentModel.id, report),
    },
    backend
  )

  const said = new SteppedText(input.onText)
  let reasoning = ''
  let errorText: string | undefined
  let finishReason = 'stop'
  const toolActivity: RoomToolActivity[] = []
  const running = new Map<string, { name: string; args: unknown; at: number }>()
  const settle = (id: string, ok: boolean, output: string) => {
    const call = running.get(id)
    if (!call) return
    running.delete(id)
    const activity: RoomToolActivity = {
      name: call.name,
      ok,
      args: call.args,
      output,
      ms: Date.now() - call.at,
    }
    toolActivity.push(activity)
    input.onToolActivity?.(activity)
  }

  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value as UIMessageChunk & Record<string, unknown>
      input.onStreamActivity?.(String(chunk.delta ?? chunk.inputTextDelta ?? '').length)
      switch (chunk.type) {
        case 'text-delta':
          said.add(String(chunk.delta ?? ''))
          break
        case 'reasoning-delta':
          reasoning += String(chunk.delta ?? '')
          break
        case 'tool-input-available': {
          const name = String(chunk.toolName)
          said.nextStep()
          running.set(String(chunk.toolCallId), { name, args: chunk.input, at: Date.now() })
          input.onToolActivity?.({ name, ok: true, args: chunk.input, running: true })
          break
        }
        case 'tool-output-available':
          settle(String(chunk.toolCallId), true, outputText(chunk.output))
          break
        case 'tool-output-error':
          settle(String(chunk.toolCallId), false, String(chunk.errorText ?? ''))
          break
        case 'error':
          errorText = String(chunk.errorText ?? '')
          break
        case 'finish':
          if (chunk.finishReason === 'length') finishReason = 'length'
          break
        default:
          break
      }
    }
  } finally {
    reader.releaseLock()
    if (!key) void (deps.close ?? ((k) => invoke('acp_close', { key: k })))(callKey).catch(() => {})
  }
  if (input.signal.aborted) throw toRoomCallError(new DOMException('aborted', 'AbortError'), input.signal)
  if (errorText !== undefined) throw new RoomCallError('provider', 'provider', errorText || 'The agent failed.')
  return {
    text: said.text,
    finishReason,
    ...(reasoning ? { reasoning } : {}),
    ...(toolActivity.length > 0 ? { toolActivity } : {}),
  }
}
