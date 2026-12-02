/**
 * Run one chat message on an ACP agent and return the reply as a chunk
 * stream, the same shape a model's reply has.
 */
import { Channel, invoke } from '@tauri-apps/api/core'
import type { UIMessageChunk } from 'ai'
import { AcpChunkMapper, type AcpEvent } from '@/lib/acp/acpChunks'
import type { AcpReport } from '@/lib/acp/acpAgents'
/** The agent config the backend takes (Rust `AgentConfig`). */
export function agentConfigOf(spec: AcpAgentSpec) {
  return {
    command: spec.command,
    args: spec.args ?? [],
    env: spec.env ?? [],
    model: spec.model?.trim() || undefined,
  }
}

type PermissionEvent = Extract<AcpEvent, { type: 'permission' }>

/** A tool this conversation runs itself and offers the agent over MCP. */
export type AcpHostTool = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export type AcpHostToolCall = { callId: string; name: string; input: unknown }

export type AcpHostToolResult = { output: string; isError?: boolean }

export type AcpRunOptions = {
  /** The conversation: one agent process and session per key. */
  key: string
  agent: AcpAgentSpec
  /** The folder the agent works in; the agent's own folder when unset. */
  cwd?: string | null
  text: string
  /** The conversation so far, sent only when the agent starts fresh. */
  history?: string
  sessionVars?: Record<string, string>
  /** Grant the agent's tool permissions without asking. */
  autoAllow: boolean
  abortSignal?: AbortSignal
  messageMetadata?: unknown
  /** Ask the person; resolves with the chosen option id, or null to decline. */
  onPermission: (event: PermissionEvent) => Promise<string | null>
  onReport?: (report: AcpReport) => void
  onNotice?: (message: string) => void
  /** Tools offered to the agent that this side runs (`onHostTool`). */
  hostTools?: AcpHostTool[]
  onHostTool?: (
    call: AcpHostToolCall,
    signal?: AbortSignal
  ) => Promise<AcpHostToolResult>
}

/** The command layer, swappable in tests. */
export type AcpBackend = {
  prompt: (args: Record<string, unknown>, channel: Channel<AcpEvent>) => Promise<unknown>
  cancel: (key: string) => Promise<unknown>
  reply: (key: string, requestId: string, optionId: string | null) => Promise<unknown>
  hostReply?: (callId: string, output: string, isError: boolean) => Promise<unknown>
}

export const tauriAcpBackend: AcpBackend = {
  prompt: (args, onEvent) => invoke('acp_prompt', { ...args, onEvent }),
  cancel: (key) => invoke('acp_cancel', { key }),
  reply: (key, requestId, optionId) =>
    invoke('acp_permission_reply', { key, requestId, optionId }),
  hostReply: (callId, output, isError) =>
    invoke('acp_host_tool_reply', { callId, output, isError }),
}

export function acpStream(
  opts: AcpRunOptions,
  backend: AcpBackend = tauriAcpBackend,
  makeChannel: () => Channel<AcpEvent> = () => new Channel<AcpEvent>()
): ReadableStream<UIMessageChunk> {
  let closed = false
  let cancel = () => {}
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      const mapper = new AcpChunkMapper()
      const push = (chunks: UIMessageChunk[]) => {
        if (closed) return
        for (const chunk of chunks) controller.enqueue(chunk)
      }
      const end = (tail: UIMessageChunk[]) => {
        if (closed) return
        push(tail)
        closed = true
        opts.abortSignal?.removeEventListener('abort', cancel)
        controller.close()
      }
      const finish = (stopReason: string) =>
        end([
          ...mapper.finish(stopReason === 'cancelled'),
          { type: 'finish-step' },
          { type: 'finish', finishReason: stopReason === 'max_tokens' ? 'length' : 'stop' },
        ] as UIMessageChunk[])

      push([
        {
          type: 'start',
          ...(opts.messageMetadata !== undefined
            ? { messageMetadata: opts.messageMetadata }
            : {}),
        } as UIMessageChunk,
        { type: 'start-step' },
      ])

      cancel = () => {
        void backend.cancel(opts.key).catch(() => {})
      }
      if (opts.abortSignal?.aborted) {
        end([...mapper.finish(true), { type: 'finish-step' }, { type: 'finish' }] as UIMessageChunk[])
        return
      }
      opts.abortSignal?.addEventListener('abort', cancel, { once: true })

      const channel = makeChannel()
      channel.onmessage = (event: AcpEvent) => {
        if (closed) return
        switch (event.type) {
          case 'done':
            finish(event.stopReason)
            return
          case 'session':
            opts.onReport?.({
              agentName: event.agentName,
              model: event.model,
              effort: event.effort,
            })
            return
          case 'notice':
            opts.onNotice?.(event.message)
            return
          case 'permission':
            void opts
              .onPermission(event)
              .catch(() => null)
              .then((optionId) =>
                backend.reply(opts.key, event.requestId, optionId ?? null)
              )
              .catch(() => {})
            return
          case 'host_tool': {
            push(mapper.map(event))
            const run = opts.onHostTool
              ? opts.onHostTool(
                  { callId: event.callId, name: event.name, input: event.input },
                  opts.abortSignal
                )
              : Promise.resolve({
                  output: `ERROR: ${event.name} cannot run here.`,
                  isError: true,
                })
            void run
              .catch((error: unknown) => ({
                output: `ERROR: ${error instanceof Error ? error.message : String(error)}`,
                isError: true,
              }))
              .then((result) => {
                const isError = Boolean(result.isError)
                push(mapper.hostResult(event.callId, result.output, isError))
                return backend.hostReply?.(event.callId, result.output, isError)
              })
              .catch(() => {})
            return
          }
          default:
            push(mapper.map(event))
        }
      }

      backend
        .prompt(
          {
            key: opts.key,
            agent: agentConfigOf(opts.agent),
            cwd: opts.cwd || opts.agent.cwd || null,
            text: opts.text,
            history: opts.history ?? null,
            sessionVars: opts.sessionVars ?? null,
            autoAllow: opts.autoAllow,
            flintTools: opts.agent.flintTools ?? false,
            hostTools: opts.hostTools?.length ? opts.hostTools : null,
          },
          channel
        )
        .catch((error: unknown) => {
          const errorText = error instanceof Error ? error.message : String(error)
          end([
            ...mapper.finish(true),
            { type: 'error', errorText },
          ] as UIMessageChunk[])
        })
      // A successful prompt ends with the channel's `done` event, which the
      // command sends before it answers.
    },
    cancel() {
      if (closed) return
      closed = true
      opts.abortSignal?.removeEventListener('abort', cancel)
      cancel()
    },
  })
}
