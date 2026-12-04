/**
 * What a chat message on an ACP agent needs from the rest of Chat: the
 * permission mode, the approval prompt, the chat's MCP variables and the
 * stream bookkeeping a model reply does in its callbacks.
 */
import type { UIMessage, UIMessageChunk } from 'ai'
import { toast } from 'sonner'
import { useToolApproval } from '@/hooks/useToolApproval'
import { requestAlwaysAskApproval } from '@/lib/chat/requestToolApproval'
import { threadMcpVars } from '@/lib/mcpSessionScope'
import {
  acpStream,
  type AcpBackend,
  type AcpRunOptions,
  tauriAcpBackend,
} from '@/lib/acp/acpStream'
import { transcriptOf, type AcpEvent } from '@/lib/acp/acpChunks'
import { rememberAcpReport } from '@/lib/acp/acpAgents'

type PermissionEvent = Extract<AcpEvent, { type: 'permission' }>

/** Chat grants an agent's tool permissions itself only when calls are not
 * asked about (auto-approve, bypass). */
export const acpChatAutoAllow = (threadId?: string): boolean =>
  useToolApproval.getState().permissionModeFor(threadId) !== 'ask'

/** The option an approval picks: allow once, else allow always; a refusal
 * picks reject once, else declines without an option. */
export function optionForAnswer(
  options: PermissionEvent['options'],
  allowed: boolean
): string | null {
  const pick = (...kinds: string[]) =>
    kinds
      .map((kind) => options.find((o) => o.kind === kind))
      .find(Boolean)?.optionId ?? null
  return allowed
    ? pick('allow_once', 'allow_always')
    : pick('reject_once', 'reject_always')
}

/** Ask the person in Chat's approval prompt, on the call's own card. */
export async function askAcpPermission(
  event: PermissionEvent,
  threadId: string,
  signal?: AbortSignal
): Promise<string | null> {
  const allowed = await requestAlwaysAskApproval(
    {
      toolCallId: event.toolCallId ?? event.requestId,
      toolName: 'acp_permission',
      input: event.input ?? { title: event.title },
    },
    threadId,
    { taskContext: event.title, signal }
  )
  return optionForAnswer(event.options, allowed)
}

/** The index of the last user message, or -1. */
function lastUserIndex(messages: UIMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return i
  }
  return -1
}

export type AcpChatTurn = {
  threadId: string
  agentId: string
  agent: AcpAgentSpec
  messages: UIMessage[]
  abortSignal?: AbortSignal
  messageMetadata?: unknown
  /** The folder the agent works in, when the surface has one (a Cowork session's). */
  cwd?: string | null
  /** Grant the agent's permissions without asking; Chat's permission mode when unset. */
  autoAllow?: boolean
  /** Tools of the surface itself, offered to the agent (a Cowork session's campaign tools). */
  hostTools?: AcpRunOptions['hostTools']
  onHostTool?: AcpRunOptions['onHostTool']
  /** Runs once when the reply ends, however it ends. */
  onEnd: (outcome: { error?: string; cancelled: boolean }) => void
}

/** The text of the latest user message. */
export function latestUserText(messages: UIMessage[]): string {
  const at = lastUserIndex(messages)
  if (at < 0) return ''
  return messages[at].parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('')
    .trim()
}

export function runAcpChatTurn(
  turn: AcpChatTurn,
  backend: AcpBackend = tauriAcpBackend
): ReadableStream<UIMessageChunk> {
  const at = lastUserIndex(turn.messages)
  const text = latestUserText(turn.messages)
  const history = transcriptOf(at > 0 ? turn.messages.slice(0, at) : [])
  const stream = acpStream(
    {
      key: turn.threadId,
      agent: turn.agent,
      cwd: turn.cwd,
      text,
      history,
      sessionVars: threadMcpVars(turn.threadId),
      autoAllow: turn.autoAllow ?? acpChatAutoAllow(turn.threadId),
      abortSignal: turn.abortSignal,
      messageMetadata: turn.messageMetadata,
      onPermission: (event) =>
        askAcpPermission(event, turn.threadId, turn.abortSignal),
      onReport: (report) => rememberAcpReport(turn.agentId, report),
      onNotice: (message) => toast.warning(message),
      hostTools: turn.hostTools,
      onHostTool: turn.onHostTool,
    },
    backend
  )
  let error: string | undefined
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    turn.onEnd({ error, cancelled: Boolean(turn.abortSignal?.aborted) })
  }
  return stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === 'error') error = chunk.errorText
        controller.enqueue(chunk)
      },
      flush: end,
      cancel: end,
    } as Transformer<UIMessageChunk, UIMessageChunk>)
  )
}
