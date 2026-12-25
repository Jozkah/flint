/* eslint-disable @typescript-eslint/no-explicit-any */
import { ANSWER_SUBAGENT_TOOL_NAME } from '@/lib/coworkSubagentQuestions'
import {
  convertToModelMessages,
  streamText,
  type LanguageModel,
  type Tool,
  type UIMessage,
  type UIMessageChunk,
} from 'ai'
import type { JSONObject } from '@ai-sdk/provider'
import type { Usage } from '@/types/coworkSession'
import type { ToolActivityContext } from '@/lib/toolActivity'
import type { SubagentDefinition } from '@/lib/coworkSubagentRegistry'
import {
  ASK_TOOL_NAME,
  TASK_TOOL_NAME,
  TEAM_TOOL_NAME,
  TODO_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
} from '@/lib/coworkTools'
import { GIT_READ_TOOL_NAME } from '@/lib/gitRead'
import { SPAWN_SESSION_TOOL_NAME } from '@/lib/spawnSession'
import { ENTER_WORKTREE_TOOL_NAME, EXIT_WORKTREE_TOOL_NAME } from '@/lib/worktreeToolNames'
import { MAX_SUBAGENT_STEPS } from '@/lib/coworkBudget'
import { DEFAULT_MAX_CONCURRENT_SUBAGENTS } from '@/lib/subagentSettings'
import { parseMemoryScope, type MemoryScope } from '@/lib/coworkSubagentMemory'
import { parseSkillList, skillListError } from '@/lib/coworkSubagentSkills'
import { isEffortLevel, type EffortLevel } from '@/lib/modelEffort'
import { isCoworkMode, type CoworkMode } from '@/lib/coworkMode'
import { ENABLE_TOOLS_NAME } from '@/lib/coworkToolGroups'
import { BACKGROUND_TASK_TOOLS } from '@/lib/coworkBackgroundTasks'
import { SESSION_MESSAGING_TOOL_NAMES } from '@/lib/sessionMessagingTools'
import { createUsageCollector } from '@/lib/tokenUsage'
import {
  NOT_WHOLE,
  runTurn,
  type PendingToolCall,
  type StreamSink,
  type ToolOutcome,
} from '@/lib/coworkRunner'
import {
  buildSubagentSystemPrompt,
  environmentOptions,
  type CoworkEnvironmentOptions,
  type PromptFolderAccess,
} from '@/lib/coworkPrompt'
import { streamCutOff } from '@/lib/streamFinish'
import { ABANDONED_CALL, attend } from '@/lib/model/attendModel'
import type { Waiting } from '@/lib/model/patientModel'
import { explainMissingModel } from '@/lib/model/missingModel'
import { explainRefusedTools } from '@/lib/model/refusedTools'
import { droppedCall } from '@/lib/cowork/run/runStepStream'
import type { ChildCompaction } from '@/lib/cowork/run/childCompaction'
import { prepareToolResultImagesForModel } from '@/lib/toolResultImages'
import type { StreamEvent } from '@/hooks/useCoworkRun'

/**
 * Nested subagent runs.
 *
 * Deliberately not routed through `CoworkChatTransport`: the transport writes
 * app-global singletons (`setCurrentStreamThreadId`, `updateLoadingModel`,
 * `updateLiveTokenStats`) that a nested run would clobber for its parent, so the
 * header would report the child's progress as the session's. This calls
 * `streamText` directly and reuses only the parent's already-created model
 * instance, so a child costs no second llama-server load.
 *
 * The cost of that reuse: llama.cpp slot params are baked in at model creation,
 * so a child prefills on the parent's slot and evicts its KV prefix, which the
 * parent then re-prefills on its next step. Fixing it means a dedicated
 * subagent slot, which is part of the still-open slot-reservation decision.
 *
 * The Rust pair `dispatch_subagent`/`await_subagent` collapses to one blocking
 * `task` call here. The SDK already emits several tool calls per step and the
 * runner dispatches them in order, so a run id to await later buys nothing.
 */

/**
 * Concurrent children when no setting says otherwise (Settings > Subagents sets
 * it). It was a fixed 3 before the setting existed.
 */
export const MAX_PARALLEL_SUBAGENTS = DEFAULT_MAX_CONCURRENT_SUBAGENTS

/**
 * Longest child answer handed to the parent whole. Past this the middle is cut:
 * a child that pastes a whole listing into its final message would otherwise
 * spend the parent's context window on exactly what delegating was meant to
 * keep out of it. Mirrors `MAX_CHILD_RESULT_CHARS` in `core/agent/subagent.rs`.
 */
export const MAX_SUBAGENT_RESULT_CHARS = 14_000
/** What survives the cut: the conclusion at the start, the caveats at the end. */
export const SUBAGENT_RESULT_HEAD_CHARS = 9_000
export const SUBAGENT_RESULT_TAIL_CHARS = 3_500

/**
 * A child's final message, capped for its parent.
 *
 * A short answer comes back untouched. A long one keeps its head and tail with a
 * note saying how much was dropped. The dispatcher keeps the full text (`full`
 * on the outcome) and adds the line that says how to read the rest with
 * `await_task`, so the whole answer stays reachable without a file or a
 * permission prompt.
 */
export function capSubagentOutput(text: string): string {
  // Code points, not UTF-16 units, so a surrogate pair is never split.
  const chars = Array.from(text)
  if (chars.length <= MAX_SUBAGENT_RESULT_CHARS) return text
  const omitted =
    chars.length - SUBAGENT_RESULT_HEAD_CHARS - SUBAGENT_RESULT_TAIL_CHARS
  return (
    chars.slice(0, SUBAGENT_RESULT_HEAD_CHARS).join('') +
    `\n\n[... ${omitted} characters omitted from the middle of the subagent's answer. ` +
    '...]\n\n' +
    chars.slice(chars.length - SUBAGENT_RESULT_TAIL_CHARS).join('')
  )
}

/**
 * Always granted to a child, whatever the allowlist says.
 *
 * A skill is a procedure the child may need to follow, and a Claude-style
 * `tools:` list never names these — so a narrowed toolset must not strip them.
 * Read-side only: authoring stays with the top-level agent.
 * Ported from `subagent.rs::SUBAGENT_SKILL_TOOLS`.
 */
const SUBAGENT_SKILL_TOOLS = ['skill_list', 'skill_read']

/**
 * Never offered to a child, whatever the allowlist says.
 *
 * `task` and `team` are the depth cap: a subagent cannot spawn subagents, alone
 * or in a graph. `ask` and `todo` belong to the parent's conversation — no card
 * is rendered for a child, and the todo list is the session's, not the errand's.
 * Matches the Rust child args, which null out `ask_requests` and
 * `todo_registry`.
 *
 * Withholding is only half of it: the dispatcher refuses these by name as well,
 * because a model can emit a call to a tool that was never advertised.
 */
/**
 * Where a child sits in the spawn tree. `depth` is its own level (a child of the
 * main agent is 1); it may spawn only while `depth < maxDepth`, and then only
 * with `task`: `team`, `workflow` and the rest stay withheld at every level.
 */
export type SpawnLimits = { depth: number; maxDepth: number }

export const canSpawn = (limits: SpawnLimits | undefined): boolean =>
  limits !== undefined && limits.depth < limits.maxDepth

const WITHHELD_FROM_SUBAGENTS = new Set<string>([
  TASK_TOOL_NAME,
  TEAM_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  SPAWN_SESSION_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  ASK_TOOL_NAME,
  TODO_TOOL_NAME,
  // Managing the parent's background tasks is the parent's business.
  ...BACKGROUND_TASK_TOOLS,
  // Cross-session messaging speaks for the session, not for an errand: a child
  // must not discover, message or wait on other sessions.
  ...SESSION_MESSAGING_TOOL_NAMES,
  // Answering is the parent's side of `ask_parent`.
  ANSWER_SUBAGENT_TOOL_NAME,
  // A child is handed its whole tool set up front; there is nothing to load.
  ENABLE_TOOLS_NAME,
])

export type SubagentRequest = {
  subagent_name: string
  description: string
  system_prompt?: string
  allowed_tools?: string[]
  /** The parent did not wait for this child (`task` with `background: true`). */
  background?: boolean
  /** A short name for this errand (3-6 words), shown on its row. */
  title?: string
  /** A configured model to run this child on, checked when it starts. */
  model?: string
  /** Reasoning effort for this child, checked against what its model offers. */
  effort?: EffortLevel
  /** Start from a copy of the parent's conversation, system prompt, tools and model. */
  fork?: boolean
  /** The `workflow` phase this child belongs to; set by the team runner, never by the model. */
  phase?: { name: string; index: number }
  /**
   * Continue a subagent that already finished, by the agent id its result gave:
   * `description` is then the follow-up, sent to the same conversation.
   */
  resume_agent_id?: string
}

export type ResolvedSubagent = {
  name: string
  systemPrompt: string
  /** `null` inherits the parent's toolset minus what is withheld. */
  allowedTools: string[] | null
  model: string | null
  /**
   * Where the definition came from. `builtin` is one of Flint's roles
   * (AH-094..099), which is what makes a change "changed by the reviewer role"
   * rather than by an agent someone named (AH-110).
   */
  scope?: SubagentDefinition['scope']
  /** The definition's own step cap, already clamped to [1, MAX_SUBAGENT_STEPS]. */
  maxTurns?: number
  /** The mode the definition asks for; capped by the parent's at the dispatcher. */
  permissionMode?: CoworkMode
  /** Prepended to the parent's delegation message. */
  initialPrompt?: string
  /** Skip project instructions for this child. */
  omitInstructions?: boolean
  /** A forked child: the parent's own system prompt and conversation, not a definition. */
  fork?: boolean
  /** Persistent memory scope, when the definition has one. */
  memory?: MemoryScope
  /** Skills preloaded into the child's context at start. */
  skills?: string[]
  /** Reasoning effort: the call's, else the definition's. */
  effort?: EffortLevel
}

/**
 * The durable identity of a resolved subagent (AH-110): a role for a built-in,
 * otherwise a named agent. Renaming the display name of a saved definition
 * changes what is shown, never what past changes point at.
 */
export function subagentActorId(resolved: {
  name: string
  scope?: SubagentDefinition['scope']
}): string {
  return `${resolved.scope === 'builtin' ? 'role' : 'agent'}:${resolved.name}`
}

/** Reject a malformed `task` call rather than running an errand with no brief. */
export function parseSubagentRequest(input: unknown): SubagentRequest | string {
  const raw = (input ?? {}) as Partial<SubagentRequest>
  if (typeof raw.subagent_name !== 'string' || !raw.subagent_name.trim()) {
    return '`task` requires a non-empty `subagent_name`'
  }
  if (typeof raw.description !== 'string' || !raw.description.trim()) {
    return '`task` requires a `description`: the subagent cannot see this conversation, so state everything it needs'
  }
  const req: SubagentRequest = {
    subagent_name: raw.subagent_name,
    description: raw.description,
  }
  if (typeof raw.system_prompt === 'string' && raw.system_prompt.trim()) {
    req.system_prompt = raw.system_prompt
  }
  if (Array.isArray(raw.allowed_tools)) {
    req.allowed_tools = raw.allowed_tools.filter(
      (t): t is string => typeof t === 'string'
    )
  }
  if (raw.background === true) req.background = true
  if (typeof raw.title === 'string' && raw.title.trim()) req.title = raw.title.trim()
  if (typeof raw.model === 'string' && raw.model.trim()) req.model = raw.model.trim().slice(0, 200)
  if (isEffortLevel(raw.effort)) req.effort = raw.effort
  if (raw.fork === true) req.fork = true
  if (typeof raw.resume_agent_id === 'string' && raw.resume_agent_id.trim()) {
    req.resume_agent_id = raw.resume_agent_id.trim().slice(0, 200)
  }
  return req
}

/**
 * The child's effective allowlist: the definition's list, narrowed by the
 * call-site list, narrowed by what the parent itself can call.
 *
 * Never widens. Fails closed on a tool the definition or the parent does not
 * permit, rather than dropping it silently — a child that quietly lost the one
 * tool it needed looks like a model failure. A definition-listed tool the parent
 * lacks *is* dropped: the definition's author cannot know the parent's mode.
 * Ported from `subagent.rs::intersect_allowed_tools`.
 */
export function intersectAllowedTools(
  definition: string[] | null | undefined,
  request: string[] | null | undefined,
  parentTools: string[]
): { tools: string[] | null } | { error: string } {
  const parent = new Set(parentTools)
  const withSkills = (tools: string[]) => {
    const out = [...tools]
    for (const skill of SUBAGENT_SKILL_TOOLS) {
      if (!out.includes(skill) && parent.has(skill)) out.push(skill)
    }
    return out
  }

  if (request && request.length > 0) {
    const effective: string[] = []
    for (const tool of request) {
      if (definition && !definition.includes(tool)) {
        return {
          error: `tool '${tool}' is outside the subagent definition's allowed_tools`,
        }
      }
      if (!parent.has(tool)) {
        return { error: `tool '${tool}' is not available to this run` }
      }
      effective.push(tool)
    }
    return { tools: withSkills(effective) }
  }
  if (definition) {
    return { tools: withSkills(definition.filter((t) => parent.has(t))) }
  }
  return { tools: null }
}

/**
 * Resolve a request against the saved definitions.
 *
 * An unknown name is only an error when no inline `system_prompt` was supplied:
 * a one-off subagent is first-class, which is what keeps `task` useful before
 * anything is saved. Ported from `subagent.rs::resolve_dispatch`.
 */
export function resolveSubagent(
  req: SubagentRequest,
  definitions: SubagentDefinition[],
  parentTools: string[]
): ResolvedSubagent | { error: string } {
  // A fork is the parent again, not a saved role: its prompt, tools and model
  // are the parent's, so no definition, allowlist or system_prompt applies.
  if (req.fork) {
    if (req.allowed_tools?.length || req.system_prompt) {
      return {
        error:
          '`fork: true` inherits the parent\'s prompt and tools; do not pass `allowed_tools` or `system_prompt` with it.',
      }
    }
    return { name: req.subagent_name, systemPrompt: '', allowedTools: null, model: null, fork: true }
  }
  const saved = definitions.find((d) => d.name === req.subagent_name)
  const denied = saved?.disallowed_tools ?? []
  const asked = req.allowed_tools?.find((t) => denied.includes(t))
  if (asked) {
    return {
      error: `tool '${asked}' is outside the subagent definition's disallowed_tools`,
    }
  }
  const narrowed = intersectAllowedTools(
    saved ? saved.allowed_tools : (req.allowed_tools ?? null),
    // An inline allowlist *is* the one-off's definition, so it is not also
    // applied as a call-site narrowing (that would compare it to itself).
    saved ? (req.allowed_tools ?? null) : null,
    parentTools
  )
  if ('error' in narrowed) return narrowed
  const named = saved?.allowed_tools?.filter((t) => !SUBAGENT_SKILL_TOOLS.includes(t)) ?? []
  if (named.length > 0 && !named.some((t) => parentTools.includes(t))) {
    return {
      error:
        `subagent '${req.subagent_name}' has no tools left: this run has none of ` +
        `those that its definition names (${named.join(', ')}).`,
    }
  }
  if (saved) {
    let allowedTools = narrowed.tools
    if (denied.length > 0) {
      // The denylist applies last, to whatever the allowlist and the parent
      // left, so it removes a tool however it got there. It needs an explicit
      // list to subtract from, so an inheriting definition starts from the
      // parent's set, which `git_read` is not part of.
      const inherited = parentTools.filter((t) => t !== GIT_READ_TOOL_NAME)
      allowedTools = (allowedTools ?? inherited).filter((t) => !denied.includes(t))
      if (allowedTools.every((t) => SUBAGENT_SKILL_TOOLS.includes(t))) {
        return {
          error:
            `subagent '${saved.name}' has no tools left: its disallowed_tools ` +
            'remove every tool it would otherwise have. Edit the definition.',
        }
      }
    }
    const skillError = skillListError(parseSkillList(saved.skills) ?? [])
    if (skillError) return { error: `subagent '${saved.name}': ${skillError}` }
    const effort = req.effort ?? (isEffortLevel(saved.effort) ? saved.effort : undefined)
    return {
      name: saved.name,
      systemPrompt: saved.system_prompt,
      allowedTools,
      model: saved.model,
      scope: saved.scope,
      ...(typeof saved.max_turns === 'number' && Number.isFinite(saved.max_turns)
        ? {
            maxTurns: Math.min(
              MAX_SUBAGENT_STEPS,
              Math.max(1, Math.floor(saved.max_turns))
            ),
          }
        : {}),
      ...(isCoworkMode(saved.permission_mode)
        ? { permissionMode: saved.permission_mode }
        : {}),
      ...(saved.initial_prompt?.trim() ? { initialPrompt: saved.initial_prompt.trim() } : {}),
      ...(saved.omit_instructions === true ? { omitInstructions: true } : {}),
      ...(parseSkillList(saved.skills) ? { skills: parseSkillList(saved.skills) } : {}),
      ...(parseMemoryScope(saved.memory) ? { memory: parseMemoryScope(saved.memory) } : {}),
      ...(effort ? { effort } : {}),
    }
  }
  if (!req.system_prompt) {
    return {
      error:
        `unknown subagent '${req.subagent_name}': no saved definition. For a ` +
        'one-off, retry with a `system_prompt` describing its role.',
    }
  }
  return {
    name: req.subagent_name,
    systemPrompt: req.system_prompt,
    allowedTools: narrowed.tools,
    model: null,
    ...(req.effort ? { effort: req.effort } : {}),
  }
}

/**
 * A `task` input with a saved definition's `background` / `isolation` defaults
 * filled in where the call said nothing. An explicit `background` or `isolate`
 * on the call (including `false`) always wins.
 *
 * `canBackground` / `canIsolate` say whether the surface offers each; a default
 * the surface cannot honour is left alone rather than refused. The existing
 * rule that a checkout cannot be combined with `allowed_tools` or `background`
 * still holds, and a refusal here names the definition's field so the model
 * knows where the combination came from.
 */
export function applyTaskDefaults(
  input: unknown,
  definition: Pick<SubagentDefinition, 'background' | 'isolation'> | undefined,
  surface: { canBackground: boolean; canIsolate: boolean }
): { input: unknown } | { error: string } {
  if (!definition || !input || typeof input !== 'object') return { input }
  const raw = input as Record<string, unknown>
  const defBackground =
    definition.background === true && surface.canBackground && raw.background === undefined
  const defIsolate =
    definition.isolation === 'worktree' && surface.canIsolate && raw.isolate === undefined
  if (!defBackground && !defIsolate) return { input }
  const background = defBackground || raw.background === true
  const isolate = defIsolate || raw.isolate === true
  if (background && isolate && (defBackground || defIsolate)) {
    return {
      error:
        "This subagent's definition sets " +
        [defBackground ? '`background: true`' : '', defIsolate ? '`isolation: worktree`' : '']
          .filter(Boolean)
          .join(' and ') +
        ', and `background` cannot be combined with `isolate`. Pass ' +
        (defBackground ? '`background: false`' : '`isolate: false`') +
        ' to choose one.',
    }
  }
  if (
    defIsolate &&
    Array.isArray(raw.allowed_tools) &&
    raw.allowed_tools.length > 0
  ) {
    return {
      error:
        "This subagent's definition sets `isolation: worktree`, which cannot be " +
        'combined with `allowed_tools` on `task`. Pass `isolate: false` or drop `allowed_tools`.',
    }
  }
  return {
    input: {
      ...raw,
      ...(defBackground ? { background: true } : {}),
      ...(defIsolate ? { isolate: true } : {}),
    },
  }
}

/** The child's advertised tools: the parent's set, minus what a child never
 * gets, then narrowed to its allowlist. */
export function subagentTools(
  parentTools: Record<string, Tool>,
  allowedTools: string[] | null,
  limits?: SpawnLimits
): Record<string, Tool> {
  const out: Record<string, Tool> = {}
  for (const [name, tool] of Object.entries(parentTools)) {
    if (WITHHELD_FROM_SUBAGENTS.has(name) && !(name === TASK_TOOL_NAME && canSpawn(limits))) continue
    // `git_read` is lent, not held by the parent: a child that inherits the
    // parent's set does not get it, only one whose allowlist names it.
    if (allowedTools ? !allowedTools.includes(name) : name === GIT_READ_TOOL_NAME) continue
    out[name] = tool
  }
  return out
}

/** Tool names a child may call, for narrowing a nested request. */
export function parentToolNames(tools: Record<string, Tool>, limits?: SpawnLimits): string[] {
  return Object.keys(tools).filter(
    (n) => !WITHHELD_FROM_SUBAGENTS.has(n) || (n === TASK_TOOL_NAME && canSpawn(limits))
  )
}

/**
 * A fair FIFO gate over concurrent children.
 *
 * Resolves in call order rather than whatever order the microtask queue
 * happens to run, so the queue position reported to the UI is the position the
 * child actually gets.
 */
class Semaphore {
  private active = 0
  private waiters: Array<() => void> = []

  constructor(private cap: number) {
    this.cap = Math.max(1, cap)
  }

  /** Change the cap; waiters that now fit start at once. */
  setCap(cap: number): void {
    this.cap = Math.max(1, Math.floor(cap))
    this.drain()
  }

  /** Number of callers currently waiting, for the queued badge. */
  get waiting(): number {
    return this.waiters.length
  }

  /** Free permits; zero means the next `acquire` will queue. */
  get available(): number {
    return Math.max(0, this.cap - this.active)
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.cap) {
      this.active += 1
      return () => this.release()
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
    return () => this.release()
  }

  private release(): void {
    this.active -= 1
    this.drain()
  }

  private drain(): void {
    while (this.waiters.length > 0 && this.active < this.cap) {
      this.active += 1
      this.waiters.shift()?.()
    }
  }
}

const gate = new Semaphore(MAX_PARALLEL_SUBAGENTS)

export type SubagentEvents = {
  /** Waiting for a concurrency slot; `waiting` is 1-based FIFO position. */
  onQueued: (waiting: number) => void
  onStart: () => void
  /** One event in the child's own transcript lane. */
  onInner: (event: StreamEvent) => void
  /** The model's server is being waited for, or, with null, no longer. */
  onWait?: (wait: Waiting | null) => void
  onEnd: (usage: Usage | null) => void
}

export type RunSubagentOptions = {
  resolved: ResolvedSubagent
  description: string
  /**
   * The conversation of a subagent that finished earlier. `description` is then
   * appended to it as the next user message instead of starting a fresh brief.
   */
  history?: UIMessage[]
  /** The parent's own system prompt, replacing the one built for a definition (a fork). */
  systemOverride?: string
  /** The spawn depth: this child's level and the most levels allowed. */
  spawn?: SpawnLimits
  /** The most children running at once, from the Subagents settings. */
  maxConcurrent?: number
  /** Tools only this child gets, beyond the parent's (`ask_parent`). */
  extraTools?: Record<string, Tool>
  /** The parent's model instance. Reused so no second load happens. */
  model: LanguageModel
  /**
   * Whether that model can see images. Decides if an image a child's tool
   * returned (a `read` of a png) is attached for it or replaced by a note.
   */
  supportsVision?: boolean
  /**
   * The parent's per-request reasoning options (the provider's native
   * thinking/effort settings). The body-level ones -- llama.cpp's budget and
   * `enable_thinking`, `reasoning_effort` -- are already part of `model`.
   */
  providerOptions?: Record<string, JSONObject>
  parentTools: Record<string, Tool>
  system: {
    workspacePath: string | null
    readOnlyFolder: string | null
    /** The session's extra attached folders, as the parent was told. */
    extraFolders?: readonly string[]
    /** The extra folders the parent's grant covers. */
    writableExtraFolders?: readonly string[]
    bashAvailable: boolean
    /**
     * The run's frozen access, so the child is told the same thing the parent
     * was. A child that believes the folder is editable when it is not writes
     * into refusals and reports work it did not do.
     */
    folderAccess?: PromptFolderAccess
    /** The parent's `JAN.md`, handed down for the same reason. */
    projectInstructions?: string | null
    /**
     * The parent's compatibility instructions, verbatim.
     *
     * The same frozen manifest, not a fresh scan: a child resolving its own
     * would be following a different set of instructions from the agent that
     * dispatched it, in the same repository, in the same run.
     */
    compatInstructions?: readonly { name: string; content: string }[]
    /** The managed worktree's own branch, handed down like the access. */
    worktreeBranch?: string | null
  } & CoworkEnvironmentOptions
  /**
   * Blocks appended to the child's system prompt after everything else: the
   * assistant or work profile the Subagents settings chose. Prompt text only;
   * the child's tools and approvals are not read from here.
   */
  extraSystem?: string[]
  /** Runs one of the child's tool calls. Same sandbox as the parent. */
  dispatch: (call: PendingToolCall, signal: AbortSignal) => Promise<ToolOutcome>
  /** Who the child's calls are recorded as (see `RunDeps.activity`). */
  activity?: () => ToolActivityContext
  /**
   * Told, with the tool names in call order, once every call of one of the
   * child's steps has its result. The session's `post-tool-batch` hooks hear it
   * tagged as a subagent's. Observe-only: never awaited, never blocking.
   */
  onBatchFinished?: (toolNames: string[]) => void
  signal: AbortSignal
  events: SubagentEvents
  /** Session tokens already spent, so a child cannot outrun the session cap. */
  sessionTokens?: number
  maxSteps?: number
  /**
   * The most tokens this child may spend, for a surface with a budget of its
   * own (a Room). Absent is the run's own allowance, which is none.
   */
  tokenLimit?: number
  /** Shortens the child's conversation when it outgrows the window. Absent, it ends there. */
  compact?: ChildCompaction
}

export type SubagentResult = {
  /** The child's final answer, which becomes the `task` tool's output. */
  output: string
  usage: Usage | null
  isError?: boolean
  /** The child's whole conversation, for a later follow-up. Absent when it was stopped. */
  messages?: UIMessage[]
  /** The answer was shortened by `capSubagentOutput`. */
  capped?: boolean
  /** The whole answer, when `output` is a shortened copy of it. */
  full?: string
  /** The child used its whole step budget without finishing. */
  stoppedAtLimit?: boolean
  sessionTokens: number
}

/** One model turn for a child, as a UI message stream the runner can consume. */
function childStep(opts: {
  model: LanguageModel
  providerOptions?: Record<string, JSONObject>
  system: string
  tools: Record<string, Tool>
  messages: UIMessage[]
  supportsVision?: boolean
  signal: AbortSignal
  /** The closing turn after the loop guard stopped the run: no tool calls. */
  textOnly?: boolean
  /** Told what the request failed with; the stream carries only its words. */
  onFailure: (failure: unknown) => void
  onWait?: SubagentEvents['onWait']
}): Promise<ReadableStream<UIMessageChunk>> {
  return (async () => {
    // An image in a tool result goes to a model that can see as an image part
    // after the tool turn, and to one that cannot as a note: never as base64
    // inside the tool message's text.
    const prepared = prepareToolResultImagesForModel(opts.messages, {
      supportsVision: opts.supportsVision === true,
    })
    const modelMessages = await convertToModelMessages(prepared, {
      ignoreIncompleteToolCalls: true,
    })
    const attended = attend(opts.model, {
      onWait: opts.onWait,
      abandoned: (id) => [droppedCall(id)],
    })
    const result = streamText({
      model: attended.model,
      system: opts.system,
      messages: modelMessages,
      abortSignal: opts.signal,
      // The model waits for its server itself (`withPatience`).
      maxRetries: 0,
      ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      tools: Object.keys(opts.tools).length > 0 ? opts.tools : undefined,
      toolChoice:
        Object.keys(opts.tools).length > 0
          ? opts.textOnly
            ? 'none'
            : 'auto'
          : undefined,
    })
    const usage = createUsageCollector()
    return attended.through(
      result.toUIMessageStream({
        messageMetadata: ({ part }) => {
          usage.observe(part)
          if (part.type !== 'finish') return undefined
          return {
            usage: usage.total((part as any).totalUsage),
            // `length` is how the runner knows the output limit ended the reply.
            finishReason: part.finishReason,
            streamCutOff: streamCutOff(part),
          }
        },
        onError: (error) => {
          opts.onFailure(error)
          const said = error instanceof Error ? error.message : String(error)
          const model = typeof opts.model === 'string' ? opts.model : opts.model.modelId
          return explainRefusedTools(explainMissingModel(said, model), model)
        },
      })
    )
  })()
}

/**
 * Run one subagent to completion and return its final answer.
 *
 * Blocking by design: the parent's `task` call resolves with the result, so the
 * model needs no run-id bookkeeping. Never throws — a failed child comes back as
 * an error string the parent can read and work around.
 */
export async function runSubagent(
  opts: RunSubagentOptions
): Promise<SubagentResult> {
  const { events, resolved } = opts
  let sessionTokens = opts.sessionTokens ?? 0

  // Report the position before queueing, so the badge shows where this child
  // actually sits rather than "queued" with no sense of how far back.
  if (opts.maxConcurrent !== undefined) gate.setCap(opts.maxConcurrent)
  if (gate.available === 0) events.onQueued(gate.waiting + 1)
  const release = await gate.acquire()
  try {
    if (opts.signal.aborted) {
      events.onEnd(null)
      return { output: '(cancelled)', usage: null, isError: true, sessionTokens }
    }
    events.onStart()

    const tools = {
      ...subagentTools(opts.parentTools, resolved.allowedTools, opts.spawn),
      ...(opts.extraTools ?? {}),
    }
    const baseSystem = opts.systemOverride ?? buildSubagentSystemPrompt(resolved.systemPrompt, {
      availableTools: Object.keys(tools),
      workspacePath: opts.system.workspacePath,
      readOnlyFolder: opts.system.readOnlyFolder,
      extraFolders: opts.system.extraFolders,
      writableExtraFolders: opts.system.writableExtraFolders,
      bashAvailable: opts.system.bashAvailable && 'bash' in tools,
      folderAccess: opts.system.folderAccess,
      projectInstructions: opts.system.projectInstructions,
      compatInstructions: opts.system.compatInstructions,
      worktreeBranch: opts.system.worktreeBranch,
      ...environmentOptions(opts.system),
      // Derived, not passed: the intersection above may have dropped them.
      webSearch: 'web_search' in tools,
    })

    const depthNote = opts.spawn
      ? `You are a subagent at depth ${opts.spawn.depth} of at most ${opts.spawn.maxDepth}. ` +
        (canSpawn(opts.spawn) && 'task' in tools
          ? 'You may hand a self-contained piece of your work to a further subagent with `task`; it will not see your conversation.'
          : 'You cannot start further subagents.')
      : undefined
    const system = [baseSystem, ...(depthNote ? [depthNote] : []), ...(opts.extraSystem ?? [])].join('\n\n')

    // A fresh history: the child does not see the parent's conversation, so the
    // description is the whole brief.
    const prior = opts.history ?? []
    const messages: UIMessage[] = [
      ...prior,
      {
        id: `sub-user-${prior.length}`,
        role: 'user',
        parts: [{ type: 'text', text: opts.description }],
      } as UIMessage,
    ]

    // Why the last reply held neither an answer nor a tool call, if it did not.
    let silent: 'limit' | 'empty' | null = null
    const sink: StreamSink = {
      onText: (delta) => events.onInner({ type: 'token', text: delta }),
      onToolStart: (id, name) =>
        events.onInner({ type: 'tool_call_started', id, name }),
      onToolDropped: (id) =>
        events.onInner({ type: 'tool_result', id, content: ABANDONED_CALL, is_error: true }),
      onToolArgsDelta: (id, delta) =>
        events.onInner({ type: 'tool_call_args_delta', id, delta }),
      onToolCall: (call) =>
        events.onInner({
          type: 'tool_call',
          id: call.toolCallId,
          name: call.toolName,
          args: call.input,
        }),
    }

    // Past the ids already in a resumed history, so none repeats.
    let n = prior.length + 1
    // The tighter of the surface's budget and the definition's own `max_turns`.
    const maxSteps = Math.min(
      opts.maxSteps ?? MAX_SUBAGENT_STEPS,
      resolved.maxTurns ?? MAX_SUBAGENT_STEPS
    )
    let failure: unknown
    const outcome = await runTurn({
      messages,
      signal: opts.signal,
      maxSteps,
      sessionTokens,
      ...(opts.tokenLimit !== undefined ? { sessionTokenLimit: opts.tokenLimit } : {}),
      deps: {
        sendStep: (msgs, signal, stepOpts) => {
          failure = undefined
          return childStep({
            model: opts.model,
            providerOptions: opts.providerOptions,
            system,
            tools,
            messages: msgs,
            supportsVision: opts.supportsVision,
            signal,
            textOnly: stepOpts?.textOnly,
            onFailure: (error) => {
              failure = error
            },
            onWait: events.onWait,
          })
        },
        stepFailure: () => failure,
        ...(opts.compact ? { compact: opts.compact({ system, tools }) } : {}),
        dispatch: opts.dispatch,
        activity: opts.activity,
        onBatchFinished: opts.onBatchFinished,
        sink,
        onStep: ({ result, outcomes }) => {
          silent =
            result.text.trim() || result.toolCalls.length > 0
              ? null
              : result.finishReason === 'length'
                ? 'limit'
                : 'empty'
          for (const [id, o] of outcomes) {
            events.onInner({
              type: 'tool_result',
              id,
              content: o.output,
              is_error: o.isError ?? false,
              diff: o.diff,
            })
          }
        },
        nextMessageId: () => `sub-asst-${n++}`,
      },
    })
    sessionTokens = outcome.sessionTokens
    events.onEnd(outcome.usage)
    const finalText = outcome.answer ?? ''

    // What it had got to goes back with whatever ended it: the parent can
    // usually finish the errand from there, or send the child on.
    const unfinished = (why: string) => ({
      output:
        why +
        (finalText ? `\n\nIts last output was:\n${capSubagentOutput(finalText)}` : ''),
      usage: outcome.usage,
      isError: true,
      sessionTokens,
      messages: outcome.messages,
      ...(finalText && capSubagentOutput(finalText) !== finalText
        ? { capped: true, full: finalText }
        : {}),
    })
    if (outcome.stoppedBy === 'error') {
      return unfinished(outcome.errorText ?? 'the subagent failed')
    }
    if (outcome.stoppedBy === 'aborted') {
      return {
        output: '(the subagent was cancelled)',
        usage: outcome.usage,
        isError: true,
        sessionTokens,
      }
    }
    if (
      outcome.stoppedBy === 'steps' ||
      outcome.stoppedBy === 'tokens' ||
      outcome.stoppedBy === 'deadline' ||
      outcome.stoppedBy === 'timeout' ||
      outcome.stoppedBy === 'loop'
    ) {
      // Report the cap plainly with whatever it did produce: the parent can
      // usually finish the errand itself, but not if it thinks the child
      // answered in full. Every limit lands here, including the ones added
      // later -- a child stopped for going in circles that reported "no
      // answer" told the parent nothing it could act on.
      const cap =
        outcome.stoppedBy === 'steps'
          ? resolved.maxTurns !== undefined && resolved.maxTurns <= (opts.maxSteps ?? MAX_SUBAGENT_STEPS)
            ? `its turn limit (max_turns ${resolved.maxTurns})`
            : `its ${maxSteps}-step budget`
          : outcome.stoppedBy === 'tokens'
            ? 'the session token budget'
            : outcome.stoppedBy === 'deadline'
              ? 'the run time limit'
              : outcome.stoppedBy === 'timeout'
                ? 'a model stream that stopped responding'
                : 'a repeating loop it could not get out of'
      return {
        ...unfinished(
          `The subagent '${resolved.name}' stopped at ${cap} without finishing.`
        ),
        // The step budget gets its own label in the Tasks panel; the other
        // limits are the run's, not the child's.
        ...(outcome.stoppedBy === 'steps' ? { stoppedAtLimit: true } : {}),
      }
    }
    if (silent) {
      // `finalText` is then a line it wrote on the way ("one last check, then
      // the review"). Handed over as the report, it read as a finished task
      // and the parent started the same task again.
      return unfinished(
        `The subagent '${resolved.name}' gave no answer: ` +
          (silent === 'limit'
            ? 'its last reply reached the output limit while it was still thinking. The same task may well end the same way: give it a smaller one, or tell the user that a higher Max Output Tokens may help.'
            : 'its last replies were empty.')
      )
    }
    // Over, but not with an answer the parent could take for one.
    if (outcome.unfinished && finalText) return unfinished(NOT_WHOLE[outcome.unfinished])
    const capped = finalText ? capSubagentOutput(finalText) : ''
    return {
      output: finalText ? capped : '(the subagent returned no answer)',
      usage: outcome.usage,
      sessionTokens,
      messages: outcome.messages,
      ...(finalText && capped !== finalText ? { capped: true, full: finalText } : {}),
    }
  } finally {
    release()
  }
}

export const __testing = { Semaphore, SUBAGENT_SKILL_TOOLS }
