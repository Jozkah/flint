/**
 * An ACP agent's events (from the `acp_prompt` command) as the chat's message
 * chunks. The whole turn is one step: the agent ran its own tools, so they are
 * provider-executed parts that Flint shows but never runs or resubmits.
 */
import type { UIMessageChunk } from 'ai'

/** One event of `acp_prompt`'s channel (Rust `AcpEvent`). */
export type AcpEvent =
  | {
      type: 'session'
      sessionId: string
      fresh: boolean
      agentName?: string
      model?: string
      effort?: string
    }
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool_call'
      id: string
      title: string
      kind?: string
      status?: string
      input?: unknown
      output?: string
    }
  | {
      type: 'tool_call_update'
      id: string
      title?: string
      status?: string
      input?: unknown
      output?: string
    }
  | { type: 'plan'; entries: Array<{ content: string; status: string }> }
  | {
      type: 'permission'
      requestId: string
      toolCallId?: string
      title: string
      input?: unknown
      options: Array<{ optionId: string; name: string; kind: string }>
    }
  | { type: 'notice'; message: string }
  /** The agent called a tool this conversation runs itself (`hostTools`). */
  | { type: 'host_tool'; callId: string; name: string; input: unknown }
  | { type: 'done'; stopReason: string }

/** The tool name a call is shown under: its ACP kind, as a Flint tool name. */
export function acpToolName(kind: string | undefined): string {
  const clean = (kind ?? 'other').toLowerCase().replace(/[^a-z0-9_]/g, '_')
  return `acp_${clean || 'other'}`
}

const PLAN_MARK: Record<string, string> = {
  completed: '[x]',
  in_progress: '[~]',
}

/** A plan update as a short checklist in the reasoning. */
export function planText(
  entries: Array<{ content: string; status: string }>
): string {
  return entries
    .map((e) => `${PLAN_MARK[e.status] ?? '[ ]'} ${e.content}`)
    .join('\n')
}

/**
 * Turns events into chunks. Text and reasoning blocks are opened on first use
 * and closed when the other kind or a tool call comes in, so the reply keeps
 * the order the agent worked in.
 */
export class AcpChunkMapper {
  private seq = 0
  private open: { kind: 'text' | 'reasoning'; id: string } | null = null
  private tools = new Map<string, { name: string; settled: boolean }>()

  private next(prefix: string): string {
    this.seq += 1
    return `${prefix}-${this.seq}`
  }

  private close(): UIMessageChunk[] {
    if (!this.open) return []
    const { kind, id } = this.open
    this.open = null
    return [{ type: kind === 'text' ? 'text-end' : 'reasoning-end', id }]
  }

  private write(kind: 'text' | 'reasoning', delta: string): UIMessageChunk[] {
    if (!delta) return []
    const out: UIMessageChunk[] = []
    if (this.open?.kind !== kind) {
      out.push(...this.close())
      const id = this.next(kind)
      this.open = { kind, id }
      out.push({ type: kind === 'text' ? 'text-start' : 'reasoning-start', id })
    }
    const id = this.open!.id
    out.push(
      kind === 'text'
        ? { type: 'text-delta', id, delta }
        : { type: 'reasoning-delta', id, delta }
    )
    return out
  }

  private settle(
    id: string,
    status: string | undefined,
    output: string | undefined
  ): UIMessageChunk[] {
    const tool = this.tools.get(id)
    if (!tool || tool.settled) return []
    if (status === 'completed') {
      tool.settled = true
      return [
        {
          type: 'tool-output-available',
          toolCallId: id,
          output: output ?? '',
          providerExecuted: true,
        },
      ]
    }
    if (status === 'failed') {
      tool.settled = true
      return [
        {
          type: 'tool-output-error',
          toolCallId: id,
          errorText: output || 'The tool failed.',
          providerExecuted: true,
        },
      ]
    }
    return []
  }

  /** The chunks for one event. `session`, `permission` and `notice` events
   * are handled by the caller and map to nothing here. */
  map(event: AcpEvent): UIMessageChunk[] {
    switch (event.type) {
      case 'text':
        return this.write('text', event.text)
      case 'thought':
        return this.write('reasoning', event.text)
      case 'plan':
        return this.write('reasoning', `\n${planText(event.entries)}\n`)
      case 'tool_call': {
        const out = this.close()
        const name = acpToolName(event.kind)
        if (!this.tools.has(event.id)) {
          this.tools.set(event.id, { name, settled: false })
          out.push({
            type: 'tool-input-available',
            toolCallId: event.id,
            toolName: name,
            input: event.input ?? {},
            providerExecuted: true,
            title: event.title,
          })
        }
        out.push(...this.settle(event.id, event.status, event.output))
        return out
      }
      case 'tool_call_update': {
        if (!this.tools.has(event.id)) {
          // An update for a call the agent never announced: show it anyway.
          return this.map({
            type: 'tool_call',
            id: event.id,
            title: event.title ?? 'Tool',
            status: event.status,
            input: event.input,
            output: event.output,
          })
        }
        return this.settle(event.id, event.status, event.output)
      }
      case 'host_tool': {
        // Shown under the tool's own name, so its approval card and result
        // render as they do for a Flint model.
        const out = this.close()
        if (!this.tools.has(event.callId)) {
          this.tools.set(event.callId, { name: event.name, settled: false })
          out.push({
            type: 'tool-input-available',
            toolCallId: event.callId,
            toolName: event.name,
            input: event.input ?? {},
            providerExecuted: true,
          })
        }
        return out
      }
      default:
        return []
    }
  }

  /** The result of a host tool call, once this side has run it. */
  hostResult(callId: string, output: string, isError: boolean): UIMessageChunk[] {
    return this.settle(callId, isError ? 'failed' : 'completed', output)
  }

  /** Close what is open and settle calls the agent left running. */
  finish(cancelled: boolean): UIMessageChunk[] {
    const out = this.close()
    for (const [id, tool] of this.tools) {
      if (tool.settled) continue
      tool.settled = true
      out.push({
        type: 'tool-output-error',
        toolCallId: id,
        errorText: cancelled ? 'Stopped.' : 'The agent ended its turn without finishing this call.',
        providerExecuted: true,
      })
    }
    return out
  }
}

/** A transcript of the conversation so far, for an agent that starts fresh. */
export function transcriptOf(
  messages: ReadonlyArray<{
    role: string
    parts: ReadonlyArray<{ type: string; text?: string }>
  }>
): string {
  return messages
    .map((m) => {
      const text = m.parts
        .map((p) => (p.type === 'text' ? (p.text ?? '') : ''))
        .join('')
        .trim()
      if (!text) return ''
      return `${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`
    })
    .filter(Boolean)
    .join('\n\n')
}
