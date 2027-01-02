/**
 * What a running agent is doing right now, in a few words, the way a
 * terminal agent's status line reads: "Thinking…", "Running bash…",
 * "Reading tool results…". Replaces a flat "Working…" that said nothing about
 * where the time was going.
 *
 * Long phases change wording so a slow step reads as slow rather than stuck.
 */
import type { CoworkTurn } from '@/types/coworkSession'
import { uiText } from '@/lib/uiText'
import { formatDuration } from '@/lib/time'

const rs = (key: string, english: string) => uiText(`tools:runStatus.${key}`, english)

export type RunPhase =
  | 'waiting'
  | 'thinking'
  | 'writing'
  | 'tool'
  | 'after-tool'

export type RunStatus = {
  phase: RunPhase
  /** Changes when the phase or its subject (the tool) changes. */
  key: string
  /** Label for a phase that has lasted `elapsedMs`. */
  label: (elapsedMs: number) => string
  /** The tool call a `tool` phase is waiting on, so it can be stopped alone. */
  callId?: string
}

/** How long a tool runs before the status line offers to stop it. */
export const STOP_TOOL_AFTER_MS = 30_000

const OPEN_THINK = /<(think|thought|thinking)>/gi
const CLOSE_THINK = /<\/(think|thought|thinking)>/gi

/** Whether the text is inside an unclosed <think> block. */
export function inThinkBlock(text: string): boolean {
  const opens = text.match(OPEN_THINK)?.length ?? 0
  const closes = text.match(CLOSE_THINK)?.length ?? 0
  return opens > closes
}

/** `mcp__server__tool_name` / `web_fetch` -> `tool name` / `web fetch`. */
export function toolLabel(name: string | undefined): string {
  if (!name) return 'a tool'
  if (name === 'task') return 'subagent'
  const base = name.split('__').pop() ?? name
  return base.replace(/[_-]+/g, ' ').trim() || 'a tool'
}

const S = 1000

function byAge(steps: Array<[number, string]>) {
  return (elapsed: number) => {
    let label = steps[0][1]
    for (const [after, text] of steps) if (elapsed >= after) label = text
    return label
  }
}

/** i18next-style translate; the tool lines below take it so they follow the UI language. */
export type StatusTranslate = (key: string, options: { tool: string }) => string

const ENGLISH: Record<string, (tool: string) => string> = {
  'tools:toolCall.runningStatus': (tool) => `Running ${tool}…`,
  'tools:toolCall.stillRunning': (tool) => `Still running ${tool}…`,
}

/**
 * Waiting on the model with nothing back yet: before the first token, or (with
 * `quiet`) after a reply that was flowing went silent. Chat and Cowork share it
 * so the wording and the slow-model escalation match.
 */
export function modelWaitStatus(quiet = false): RunStatus {
  return {
    phase: 'waiting',
    key: quiet ? 'waiting:quiet' : 'waiting',
    label: byAge(
      quiet
        ? [
            [0, rs('stillWaitingModel', 'Still waiting for the model…')],
            [60 * S, rs('modelSlow', 'The model is taking a while…')],
          ]
        : [
            [0, rs('waitingModel', 'Waiting for the model…')],
            [15 * S, rs('stillWaitingModel', 'Still waiting for the model…')],
            [60 * S, rs('modelSlow', 'The model is taking a while…')],
          ]
    ),
  }
}

/** The model is thinking, and none of its answer is there yet. */
function thinkingStatus(): RunStatus {
  return {
    phase: 'thinking',
    key: 'thinking',
    label: byAge([
      [0, rs('thinking', 'Thinking…')],
      [20 * S, rs('stillThinking', 'Still thinking…')],
      [60 * S, rs('thinkingHard', 'Thinking hard…')],
    ]),
  }
}

/** The first call of the last step that still has no result. */
function atWork(
  turns: readonly CoworkTurn[],
  settled: (callId: string) => boolean
): CoworkTurn | undefined {
  let found: CoworkTurn | undefined
  for (let i = turns.length - 1; i >= 0 && turns[i].role === 'tool'; i -= 1) {
    const { status, callId } = turns[i]
    if (status !== 'done' && !(callId && settled(callId))) found = turns[i]
  }
  return found
}

/**
 * `thinking`: the model sends its thoughts apart from the answer, as most
 * services do, so no turn says that it is at work. Without it the line asked
 * the user after two minutes to stop a model that was thinking.
 *
 * `settled`: whether a call has its result already. The rows of a step keep
 * saying that they run until all of its calls are done.
 */
export function runStatus(
  running: boolean,
  turns: readonly CoworkTurn[],
  t?: StatusTranslate,
  thinking = false,
  settled: (callId: string) => boolean = () => false
): RunStatus | null {
  if (!running) return null
  const say = (key: string, tool: string) =>
    t ? t(key, { tool }) : ENGLISH[key](tool)
  const last = atWork(turns, settled) ?? turns.at(-1)
  if (thinking && !(last?.role === 'tool' && last.status !== 'done')) return thinkingStatus()
  if (!last || last.role === 'user') return modelWaitStatus()
  if (last.role === 'tool') {
    if (last.status !== 'done') {
      const name = toolLabel(last.name)
      return {
        phase: 'tool',
        key: `tool:${last.callId ?? name}`,
        callId: last.callId,
        label: byAge([
          [0, say('tools:toolCall.runningStatus', name)],
          [30 * S, say('tools:toolCall.stillRunning', name)],
        ]),
      }
    }
    return {
      phase: 'after-tool',
      key: `after:${last.callId ?? ''}`,
      label: byAge([
        [0, rs('readingResults', 'Reading tool results…')],
        [10 * S, rs('waitingModel', 'Waiting for the model…')],
        [45 * S, rs('stillWaitingModel', 'Still waiting for the model…')],
        [60 * S, rs('modelSlow', 'The model is taking a while…')],
        [
          120 * S,
          rs(
            'noReplyToResults',
            'No reply to the tool results yet. Stop to cancel, or keep waiting.'
          ),
        ],
      ]),
    }
  }
  const text = last.content ?? ''
  if (inThinkBlock(text)) return thinkingStatus()
  if (!text.replace(CLOSE_THINK, '').trim()) {
    return {
      phase: 'waiting',
      key: 'waiting',
      label: byAge([
        [0, rs('waitingModel', 'Waiting for the model…')],
        [15 * S, rs('stillWaitingModel', 'Still waiting for the model…')],
      ]),
    }
  }
  return { phase: 'writing', key: 'writing', label: () => rs('writing', 'Writing…') }
}

/** `9s`, `1m 05s`. */
export function formatElapsed(ms: number): string {
  return formatDuration(Math.max(0, ms), {
    style: 'units',
    rounding: 'floor',
    largest: 'minute',
    pad: true,
  })
}
