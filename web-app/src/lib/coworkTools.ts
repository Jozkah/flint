/**
 * The tool set advertised to a Cowork run.
 *
 * Schemas for the built-ins come from Rust (`toolSchemas()`), so there is one
 * source of truth for what they accept. The three client-only tools below are
 * transcribed from their Rust counterparts (`todo.rs`, `interaction.rs`,
 * `subagent.rs`) so the CLI and the desktop advertise the same contract.
 */
import {
  ANSWER_SUBAGENT_TOOL_NAME,
  answerSubagentTool,
} from '@/lib/coworkSubagentQuestions'
import { TEAM_TOOL_NAME } from '@/lib/coworkTeam'
import { WORKFLOW_TOOL_NAME, workflowTool } from '@/lib/coworkWorkflow'
import { offerSignature, type ToolGroupId } from '@/lib/coworkToolGroups'
import { jsonSchema, type Tool } from 'ai'
import { getAgentToolSchemas } from '@/lib/agentTools'
import {
  AWAIT_TASK_TOOL_NAME,
  BACKGROUND_TASK_TOOLS,
  CANCEL_TASK_TOOL_NAME,
  TASK_STATUS_TOOL_NAME,
} from '@/lib/coworkBackgroundTasks'
import {
  BRIEF_RULE,
  DELEGATE_WHEN,
  DO_NOT_DELEGATE,
  NOT_SHOWN_TO_USER,
  subagentChoices,
} from '@/lib/coworkSubagentGuide'
import type {
  ComponentReport,
  ToolSchema,
} from '@janhq/tauri-plugin-agent-tools-api'
import { isBrowserActionTool } from '@/lib/browserAgent'
import { useVisualizeConfig } from '@/hooks/useVisualizeConfig'
import { visualizeSchemas } from '@/lib/visualize/tools'
import { chatReadSchema } from '@/lib/chatReadTool'
import { STOP_SESSION_TOOL_NAME } from '@/lib/sessionMessagingTools'
import { SPAWN_SESSION_TOOL_NAME, spawnSessionTool } from '@/lib/spawnSession'
import {
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  enterWorktreeTool,
  exitWorktreeTool,
} from '@/lib/worktreeTools'
import { campaignToolSchemas } from '@/lib/campaignToolSchemas'
import {
  WEB_FETCH_DESCRIPTION,
  WEB_FETCH_INPUT_SCHEMA,
  IMAGE_SEARCH_DESCRIPTION,
  IMAGE_SEARCH_INPUT_SCHEMA,
  WEB_SEARCH_DESCRIPTION,
  WEB_SEARCH_INPUT_SCHEMA,
} from '@/lib/webSearchTool'

/** Tools that can mutate something. Withheld, and refused, in plan mode. */
export const PLAN_DENIED_TOOLS = new Set([
  'write',
  'edit',
  'bash',
  'computer',
  'memory_write',
  'skill_write',
  'task',
  'spawn_session',
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
])

/**
 * Browser tools that act on a page (click, type, press, select). Review mode
 * changes nothing, so they are withheld there and refused by the dispatcher.
 * Kept apart from PLAN_DENIED_TOOLS: those go through the edit-consent policy,
 * which has nothing to say about a web page, and the browser tools ask for
 * their own approval (lib/browserAgent.ts).
 */
export const isReviewDeniedBrowserTool = (name: string): boolean =>
  isBrowserActionTool(name) || name === 'browser'

/**
 * Tools that run commands or change the machine. Review mode changes nothing,
 * so these are withheld there (whole tool, including any read-only
 * subcommands) and refused by the dispatcher.
 */
export const REVIEW_DENIED_TOOLS = new Set([
  'host_powershell',
  'host_build',
  'host_wsl',
  'host_ssh',
  'host_action',
  'host_package',
  'docker',
  'git_clone',
  // Spends the graphics card and writes to the gallery / starts an app.
  'studio_generate_image',
  'studio_open_in_editor',
])

export const isReviewDeniedTool = (name: string): boolean =>
  isReviewDeniedBrowserTool(name) || REVIEW_DENIED_TOOLS.has(name)

/** Named `todo` to match the Rust tool: the plan-mode addendum instructs the
 * model to call `todo` by name, so renaming it here breaks that prompt. */
export { TEAM_TOOL_NAME, WORKFLOW_TOOL_NAME }
export const TODO_TOOL_NAME = 'todo'

export const ASK_TOOL_NAME = 'ask'
export const TASK_TOOL_NAME = 'task'

/** Tools Cowork dispatches itself rather than handing to the Rust plugin. */
export const CLIENT_TOOL_NAMES = new Set([
  TODO_TOOL_NAME,
  ASK_TOOL_NAME,
  TASK_TOOL_NAME,
  SPAWN_SESSION_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  TEAM_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  ...BACKGROUND_TASK_TOOLS,
])

const todoTool: Tool = {
  description:
    'Manage the canonical session todo list: init/start/done/drop/rm/append/view. One call applies one operation. Tasks advance automatically in phase and task order after done or drop; start only confirms the current task. init takes `list` or `items`, never `phase`/`task` directly. Mark a task done only if every part of it happened; if a check could not run, drop it and say why.',
  inputSchema: jsonSchema({
    type: 'object',
    properties: {
      op: {
        type: 'string',
        enum: ['init', 'start', 'done', 'drop', 'rm', 'append', 'view'],
      },
      list: {
        type: 'array',
        minItems: 1,
        description: 'For init: [{phase, items}]',
        items: {
          type: 'object',
          properties: {
            phase: { type: 'string' },
            items: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
          },
          required: ['phase', 'items'],
          additionalProperties: false,
        },
      },
      items: {
        type: 'array',
        minItems: 1,
        description: 'For init (flat, single unnamed phase) or append.',
        items: { type: 'string', minLength: 1 },
      },
      task: { type: 'string', minLength: 1 },
      phase: { type: 'string', minLength: 1 },
      all: { type: 'boolean' },
    },
    required: ['op'],
    additionalProperties: false,
  }),
} as Tool

/**
 * What the model is told about `ask`. Mirrors `ASK_TOOL_DESCRIPTION` in
 * src-tauri/src/core/agent/interaction.rs; keep the two in step.
 */
export const ASK_TOOL_DESCRIPTION =
  'Ask the user one or more multiple-choice questions and wait for the answers. ' +
  "Use it when you need the user's input to proceed well: the request is ambiguous, there are several reasonable approaches " +
  'and the choice is theirs, or a preference (naming, scope, library, style) is missing. ' +
  'Do not ask what you can find out yourself by reading files or searching, and do not ask for permission to use tools. ' +
  'For each question propose 2-4 concrete options, each a short label with a one-line description of what it means or costs. ' +
  'Set `recommended` to the index of the option you would pick. Set `multi` when the choices are not exclusive. ' +
  'The user can always type their own answer instead, so never add an "Other" option. ' +
  'Batch related questions into one call rather than asking one at a time. ' +
  "Each answer comes back as the question followed by the chosen label(s) or the user's own text."

const askTool: Tool = {
  description: ASK_TOOL_DESCRIPTION,
  inputSchema: jsonSchema({
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        description: 'One or more questions; batch related questions into one call.',
        items: {
          type: 'object',
          properties: {
            id: {
              type: 'string',
              minLength: 1,
              description:
                'Short stable key for this question, unique in the call (e.g. "db"). The answer comes back under it.',
            },
            question: {
              type: 'string',
              minLength: 1,
              description: 'The full question, one decision, ending with a question mark.',
            },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 5,
              description:
                '2-4 concrete choices you propose (at most 5). Do not add an "Other" option; the user can always type their own answer.',
              items: {
                type: 'object',
                properties: {
                  label: {
                    type: 'string',
                    minLength: 1,
                    description: 'A few words naming the choice.',
                  },
                  description: {
                    type: 'string',
                    description: 'One short line: what this choice means or its trade-off.',
                  },
                },
                required: ['label'],
                additionalProperties: false,
              },
            },
            multi: {
              type: 'boolean',
              description: 'true when choices are not exclusive and the user may pick several.',
            },
            recommended: {
              type: 'integer',
              minimum: 0,
              maximum: 4,
              description: '0-based index of the option you recommend; it is marked in the UI.',
            },
          },
          required: ['id', 'question', 'options'],
          additionalProperties: false,
        },
      },
    },
    required: ['questions'],
    additionalProperties: false,
  }),
} as Tool

/**
 * Several children on one piece of work, with an order between them.
 *
 * Separate from `task` rather than an option on it, because the interesting
 * part is the graph: what waits for what, and which tasks would collide. A
 * single call carrying the whole plan is what makes those answerable before
 * anything runs — asked one `task` at a time, they cannot be.
 */
/** What `team` tells the model; exported so its size and wording are tested. */
export function teamDescription(subagentNames: string[]): string {
  return [
    'Run several subagents on one piece of work. Independent tasks run at the same time (a few at once); `depends_on` orders the rest. ' +
      'Use it when the work splits into independent parts (one task per module, a review beside a test run) or when one part must finish before another starts. ' +
      'For a single job use `task`; do not use it for a lookup you can do yourself.',
    'Each child cannot see this chat, so every `description` must be a complete brief: the goal, the files or names involved, and what to report back. ' +
      "The user does not see the children's output: read the results and tell them what matters.",
    'Declare in `writes` the files or folders a task will change, and in `deletes` and `renames` what it removes or moves: ' +
      'when two unordered tasks would change the same paths, the user is shown the overlap before anything runs. ' +
      'Paths only read go in `reads` and never conflict. Set `isolate` on a task whose changes must not reach the attached folder or its siblings. ' +
      'Only the tester role has a shell, so do not ask the others to build or run tests. ' +
      'A reviewer of other tasks’ output must list them in `depends_on`.',
    subagentChoices(subagentNames),
  ].join('\n')
}

export function teamTool(subagentNames: string[]): Tool {
  return {
    description: teamDescription(subagentNames),
    inputSchema: jsonSchema({
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                minLength: 1,
                description: 'Short, unique in this team.',
              },
              description: {
                type: 'string',
                minLength: 1,
                description: 'The whole brief; the child sees nothing else.',
              },
              subagent_name: { type: 'string', minLength: 1 },
              title: {
                type: 'string',
                description: 'A short name for this task, 3-6 words, shown on its row.',
              },
              model: {
                type: 'string',
                description: 'Optional. A configured model id to run this on instead of the default, for example a faster one for a read-only survey. Leave out unless you have a reason.',
              },
              depends_on: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                description: 'Task ids that must complete before this starts.',
              },
              writes: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                description:
                  'Files or folders this task expects to change, relative to the project.',
              },
              reads: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                description: 'Paths this task only reads. Never a conflict.',
              },
              deletes: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                description: 'Files or folders this task expects to delete.',
              },
              renames: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    from: { type: 'string', minLength: 1 },
                    to: { type: 'string', minLength: 1 },
                  },
                  required: ['from', 'to'],
                  additionalProperties: false,
                },
                description: 'Moves this task expects to make.',
              },
              retries: {
                type: 'integer',
                minimum: 0,
                maximum: 2,
                description:
                  'Extra attempts if this task fails, at most 2. Only worth ' +
                  'setting for work that can fail transiently; a refusal fails ' +
                  'the same way every time.',
              },
              isolate: {
                type: 'boolean',
                description:
                  'Give this task its own checkout of the project. Its ' +
                  'changes go nowhere else and nothing downstream can see ' +
                  'them, so a task that waits on an isolated task that ' +
                  'changes files is refused.',
              },
            },
            required: ['id', 'description'],
            additionalProperties: false,
          },
        },
      },
      required: ['tasks'],
      additionalProperties: false,
    }),
  } as Tool
}

/**
 * What a surface can do with `task`. Cowork has a `team` to point at and a
 * checkout to isolate into; plain chat and Rooms have neither, so their copy of
 * the tool does not mention them.
 */
export type DelegationOptions = { team: boolean; isolate: boolean; background: boolean }
export const COWORK_DELEGATION: DelegationOptions = {
  team: true,
  isolate: true,
  background: true,
}

/** What `task` tells the model; exported so its size and wording are tested. */
export function taskDescription(
  subagentNames: string[],
  opts: DelegationOptions = COWORK_DELEGATION
): string {
  const how = opts.background
    ? 'By default this blocks until the subagent answers, and calls in one message run one after another. To run several at once, set background:true on each: it returns a task_id immediately and the subagent keeps working while you do other things; collect each with await_task (task_status checks on them, cancel_task stops one).' +
      (opts.team ? ' `team` runs a declared set with an order.' : '')
    : 'This blocks until the subagent answers, and calls in one message run one after another.'
  return [
    `Hand a self-contained job to a subagent: a nested agent with its own context and tools. ${BRIEF_RULE}`,
    DELEGATE_WHEN,
    DO_NOT_DELEGATE,
    how,
    NOT_SHOWN_TO_USER,
    `${subagentChoices(subagentNames)} For a one-off, give a descriptive subagent_name and a system_prompt.` +
      (opts.isolate
        ? ' Set isolate:true for a job that changes files you want reviewed first.'
        : ''),
  ].join('\n')
}

export function taskTool(
  subagentNames: string[],
  opts: DelegationOptions = COWORK_DELEGATION
): Tool {
  return {
    description: taskDescription(subagentNames, opts),
    inputSchema: jsonSchema({
      type: 'object',
      properties: {
        subagent_name: { type: 'string', minLength: 1 },
        title: {
          type: 'string',
          description: 'A short name for this errand, 3-6 words, shown on its row.',
        },
        model: {
          type: 'string',
          description: 'Optional. A configured model id to run this on instead of the default, for example a faster one for a read-only survey. Leave out unless you have a reason.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: 'Optional. Reasoning effort for this subagent where its model offers one; ignored otherwise. Leave out to use the default.',
        },
        description: { type: 'string', minLength: 1 },
        fork: {
          type: 'boolean',
          description:
            'Optional. true: the subagent starts with a read-only copy of this conversation so far, your system prompt, tools and model, then `description` as its next message. Foreground only, cannot start subagents, counts against the same limits. Use when the job depends on what was already discussed.',
        },
        resume_agent_id: {
          type: 'string',
          minLength: 1,
          description:
            'Continue a subagent that already finished, using the agent_id its result gave. `description` is then the follow-up message to it; it keeps everything it learned, so do not repeat the original brief. Pass its same subagent_name.',
        },
        system_prompt: {
          type: 'string',
          minLength: 1,
          description: 'For a one-off subagent with no saved definition.',
        },
        allowed_tools: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
        },
        ...(opts.isolate
          ? {
              isolate: {
                type: 'boolean' as const,
                description:
                  'Give this subagent a checkout of its own, so its file changes do not reach the attached folder until the user reviews them. Not combinable with allowed_tools or background.',
              },
            }
          : {}),
        ...(opts.background
          ? {
              background: {
                type: 'boolean' as const,
                description:
                  'Start it and return a task_id at once instead of waiting. Collect the answer with await_task.',
              },
            }
          : {}),
      },
      required: ['subagent_name', 'description'],
      additionalProperties: false,
    }),
  } as Tool
}

const taskIdProperty = {
  type: 'string' as const,
  minLength: 1,
  description: 'The task_id that `task` with background:true returned.',
}

export const awaitTaskTool: Tool = {
  description:
    'Wait for a background task to finish and return its final answer. If the answer comes back shortened, call again with the same task_id and an offset to read the omitted part. Can be called again for a task that already finished.',
  inputSchema: jsonSchema({
    type: 'object',
    properties: {
      task_id: taskIdProperty,
      offset: {
        type: 'integer',
        minimum: 0,
        description:
          'Only for an answer that came back shortened: the character to continue reading from.',
      },
    },
    required: ['task_id'],
    additionalProperties: false,
  }),
} as Tool

export const taskStatusTool: Tool = {
  description:
    'Say whether background tasks are running, done, failed or cancelled, and for how long. Without task_id it lists every background task of this run. Does not wait.',
  inputSchema: jsonSchema({
    type: 'object',
    properties: { task_id: taskIdProperty },
    additionalProperties: false,
  }),
} as Tool

export const cancelTaskTool: Tool = {
  description:
    'Stop one background task. Its partial work is discarded. A task that already finished is left alone.',
  inputSchema: jsonSchema({
    type: 'object',
    properties: { task_id: taskIdProperty },
    required: ['task_id'],
    additionalProperties: false,
  }),
} as Tool

/**
 * The delegation tools for a surface that is not Cowork: `task` with the
 * options it can honour, and the three tools that manage its background
 * children.
 */
export function delegationTools(
  subagentNames: string[],
  opts: DelegationOptions
): Record<string, Tool> {
  return {
    [TASK_TOOL_NAME]: taskTool(subagentNames, opts),
    ...(opts.background
      ? {
          [AWAIT_TASK_TOOL_NAME]: awaitTaskTool,
          [TASK_STATUS_TOOL_NAME]: taskStatusTool,
          [CANCEL_TASK_TOOL_NAME]: cancelTaskTool,
        }
      : {}),
  }
}

export type CoworkToolOptions = {
  planMode: boolean
  subagentNames: string[]
  /** Depth 1+ cannot spawn further subagents; mirrors the Rust loop's cap. */
  allowSubagents: boolean
  /**
   * This session was itself started by `spawn_session`: it cannot start another
   * nested chat, so it is never offered the tool (the dispatcher still refuses).
   */
  spawned?: boolean
  /**
   * Follows the global web-search setting, the same one chat reads. Cowork has
   * no toggle of its own: the surface configures nothing about its tool set, so
   * this is a Settings-level capability rather than a per-session choice.
   */
  webSearch: boolean
  /**
   * The folder this session is attached to, so readiness is probed for the
   * project the tools will actually work in rather than for nothing.
   */
  projectRoot?: string
  /**
   * The components only the renderer's stores can answer for -- provider
   * reachability, the resolved context window, MCP connection state. Rust
   * decides what they mean; see `environmentReadiness`.
   */
  reported?: ComponentReport[]
  /**
   * This run is a top-level session that may coordinate a campaign
   * (docs/CAMPAIGNS.md). Never set for a campaign task, a subagent or chat.
   */
  campaignCoordinator?: boolean
  /**
   * A campaign session on a small context window (32K or less): the tool set
   * is cut to what the role needs. The built-in schemas alone are about 60 000
   * characters, which is most of a 32K window. `coordinator` keeps the reads
   * and the campaign tools; `task` keeps the work tools and drops the rest.
   */
  slim?: 'coordinator' | 'task'
  /**
   * Lean tool set (`coworkToolGroups.ts`): the groups this run starts with.
   * Specialist tools in any other group are held back until the model asks for
   * them with `enable_tools`. Undefined advertises everything, as before.
   */
  offerGroups?: readonly ToolGroupId[]
  /**
   * The model's window is small: more of the set waits behind `enable_tools`
   * (the `smallWindowOnly` groups), and the prompt only names the skills.
   */
  smallWindow?: boolean
}

/** Windows at or under this many tokens get the slim tool set in a campaign. */
export const SMALL_WINDOW_TOKENS = 32_768

/** Tools a campaign session never needs, whatever its role. */
const SLIM_DENIED = new Set([
  'computer',
  'screenshot',
  'clipboard',
  'open_path',
  'open_in_browser',
  'image_gen',
  'image_edit',
  'image_view',
  'studio_list_generations',
  'studio_generate_image',
  'studio_open_in_editor',
  'host_ssh',
  'host_wsl',
  'host_package',
  'host_action',
  'host_query',
  'host_build',
  'host_powershell',
  'docker',
  'windows_events',
  'local_http',
  'list_plugins',
  'memory_propose',
  'skill_write',
  'notify_user',
  'git_clone',
])

/** What a coordinator does not do itself: write code, run commands, drive a browser. */
const SLIM_COORDINATOR_DENIED = new Set([
  'bash',
  'git',
  'write',
  'edit',
  'browser',
])

/** Whether `slim` removes this tool. */
export function slimDenies(
  name: string,
  slim: 'coordinator' | 'task' | undefined
): boolean {
  if (!slim) return false
  if (SLIM_DENIED.has(name)) return true
  // The older per-action browser tools duplicate `browser`.
  if (name.startsWith('browser_')) return true
  return slim === 'coordinator' && SLIM_COORDINATOR_DENIED.has(name)
}

/**
 * The signature that must stay stable for the KV prefix to survive a run.
 *
 * Any change to advertised tool JSON changes the prompt prefix, and an agent
 * turn re-prefills 20+ times — so the record is frozen for a run's lifetime and
 * a mode change only takes effect on the next message.
 */
export function coworkToolSignature(
  opts: CoworkToolOptions,
  sandboxEnforces: boolean
): string {
  return [
    opts.planMode ? 'plan' : 'normal',
    sandboxEnforces ? 'jail' : 'nojail',
    opts.allowSubagents ? opts.subagentNames.join(',') : 'nosub',
    opts.spawned ? 'spawned' : 'top',
    opts.projectRoot ? 'wt' : 'nowt',
    opts.webSearch ? 'web' : 'noweb',
    opts.campaignCoordinator ? 'campaign' : 'nocampaign',
    opts.slim ?? 'full',
    offerSignature(opts.offerGroups ? new Set(opts.offerGroups) : undefined),
    opts.smallWindow ? 'small' : 'roomy',
    useVisualizeConfig.getState().enabled ? 'viz' : 'noviz',
    // Readiness is part of the signature because it changes the advertised
    // tools: a shell that starts after a retry must produce a different tool
    // set on the next message, and a signature that ignored it would keep
    // serving the old one for the life of the run.
    readinessSignature(opts.reported),
  ].join('|')
}

/**
 * The advertised set with the web tools added or removed, in place.
 *
 * A web-search toggle is a Settings change, and Settings changes apply at the
 * next run: the set is frozen for a run's lifetime, so toggling mid-run must
 * not rebuild it (that would change the tool JSON and discard the prompt
 * prefix on the next of this turn's many prefills). The web tools are the
 * only part of the set a Settings toggle touches, so they are added or removed
 * from the frozen record rather than rebuilt from the backend's schemas.
 */
export function applyWebSearchToTools(
  tools: Record<string, Tool>,
  webSearch: boolean
): Record<string, Tool> {
  const next = { ...tools }
  if (webSearch) {
    next['web_search'] = {
      description: WEB_SEARCH_DESCRIPTION,
      inputSchema: jsonSchema(WEB_SEARCH_INPUT_SCHEMA as Record<string, unknown>),
    } as Tool
    next['web_fetch'] = {
      description: WEB_FETCH_DESCRIPTION,
      inputSchema: jsonSchema(WEB_FETCH_INPUT_SCHEMA as Record<string, unknown>),
    } as Tool
    next['image_search'] = {
      description: IMAGE_SEARCH_DESCRIPTION,
      inputSchema: jsonSchema(IMAGE_SEARCH_INPUT_SCHEMA as Record<string, unknown>),
    } as Tool
  } else {
    delete next['web_search']
    delete next['web_fetch']
    delete next['image_search']
  }
  return next
}

/**
 * The part of readiness that can change which tools are advertised.
 *
 * State and reason only -- not timestamps, which change on every probe and
 * would re-prefill a 20-turn agent run for no reason at all.
 */
function readinessSignature(reported: ComponentReport[] | undefined): string {
  if (!reported?.length) return 'noready'
  return reported
    .map((r) => `${r.component}:${r.state}`)
    .sort()
    .join(',')
}

/** Filter a name list down to what this mode may call. */
export function allowedToolNames(
  names: string[],
  opts: CoworkToolOptions
): string[] {
  return names.filter((name) => {
    if (opts.planMode && PLAN_DENIED_TOOLS.has(name)) return false
    if (opts.planMode && isReviewDeniedTool(name)) return false
    if (opts.planMode && name === STOP_SESSION_TOOL_NAME) return false
    if (
      (name === TASK_TOOL_NAME || BACKGROUND_TASK_TOOLS.has(name)) &&
      !opts.allowSubagents
    ) {
      return false
    }
    return true
  })
}

export async function buildCoworkTools(
  opts: CoworkToolOptions
): Promise<Record<string, Tool>> {
  // `session` scope: Cowork is the surface the backend offers the
  // session-messaging tools to. Sessions message each other whatever their
  // project, so only `stop_session`, which stays inside one project, needs a
  // folder: without one it would be a call guaranteed to end in `no_project`.
  const schemas = await getAgentToolSchemas(
    opts.projectRoot,
    opts.reported,
    'session'
  )
  const runnableSchemas = opts.projectRoot
    ? schemas
    : schemas.filter((schema) => schema.function.name !== STOP_SESSION_TOOL_NAME)
  return coworkToolsFromSchemas(runnableSchemas, opts)
}

/**
 * Cowork's outer tool lifecycle currently hard-stops one foreground `bash`
 * call at 120 seconds. The backend schema historically allowed any integer,
 * so the model could request 300/600/900 seconds and still be killed at 120.
 * Make the advertised contract match the execution contract. Long work should
 * be started as a background job (background:true, omit timeout), which returns
 * a job id immediately instead of burning the run's wall-clock budget.
 */
export const COWORK_BASH_FOREGROUND_TIMEOUT_MAX = 120

function coworkBuiltinSchema(s: ToolSchema): {
  description: string
  parameters: Record<string, unknown>
} {
  if (s.function.name !== 'bash') {
    return {
      description: s.function.description,
      parameters: s.function.parameters as Record<string, unknown>,
    }
  }

  const parameters = JSON.parse(
    JSON.stringify(s.function.parameters)
  ) as Record<string, unknown>
  const properties = parameters.properties as
    | Record<string, Record<string, unknown>>
    | undefined
  if (properties?.timeout) {
    properties.timeout.maximum = COWORK_BASH_FOREGROUND_TIMEOUT_MAX
    properties.timeout.description =
      'Seconds to wait, at most 120. For work that may take longer, set background:true and omit timeout so the call returns a job_id immediately.'
  }
  return {
    description:
      s.function.description +
      ' A foreground call may wait at most 120 seconds. For longer commands use background:true and omit timeout; collect the returned job_id later instead of increasing timeout.',
    parameters,
  }
}

/**
 * The advertised tool set from the backend's schemas, with no I/O.
 *
 * Split from `buildCoworkTools` so the session details can measure the tool
 * set a run would send without probing readiness, spawning anything or asking
 * for a grant: everything here is plain schema construction.
 */
export function coworkToolsFromSchemas(
  schemas: readonly ToolSchema[],
  opts: Pick<
    CoworkToolOptions,
    | 'planMode'
    | 'webSearch'
    | 'allowSubagents'
    | 'spawned'
    | 'projectRoot'
    | 'subagentNames'
    | 'campaignCoordinator'
    | 'slim'
    | 'offerGroups'
  >
): Record<string, Tool> {
  const tools: Record<string, Tool> = {}

  for (const s of schemas) {
    const name = s.function.name
    if (opts.planMode && PLAN_DENIED_TOOLS.has(name)) continue
    if (opts.planMode && isReviewDeniedTool(name)) continue
    // Review (plan) mode changes nothing, and stopping another session's run
    // is a change. Withheld here and refused by the dispatcher too.
    if (opts.planMode && name === STOP_SESSION_TOOL_NAME) continue
    if (slimDenies(name, opts.slim)) continue
    const schema = coworkBuiltinSchema(s)
    tools[name] = {
      description: schema.description,
      inputSchema: jsonSchema(schema.parameters),
    } as Tool
  }

  // Reads, so plan mode keeps them: research is most of what planning is.
  if (opts.webSearch) {
    tools['web_search'] = {
      description: WEB_SEARCH_DESCRIPTION,
      inputSchema: jsonSchema(
        WEB_SEARCH_INPUT_SCHEMA as Record<string, unknown>
      ),
    } as Tool
    tools['web_fetch'] = {
      description: WEB_FETCH_DESCRIPTION,
      inputSchema: jsonSchema(
        WEB_FETCH_INPUT_SCHEMA as Record<string, unknown>
      ),
    } as Tool
    tools['image_search'] = {
      description: IMAGE_SEARCH_DESCRIPTION,
      inputSchema: jsonSchema(
        IMAGE_SEARCH_INPUT_SCHEMA as Record<string, unknown>
      ),
    } as Tool
  }

  // Inline widgets draw nothing outside the transcript, so review mode keeps them.
  if (useVisualizeConfig.getState().enabled && !opts.slim) {
    for (const schema of visualizeSchemas()) {
      tools[schema.function.name] = {
        description: schema.function.description,
        inputSchema: jsonSchema(schema.function.parameters),
      } as Tool
    }
  }

  // Reads a conversation the user mentioned; changes nothing, so review mode
  // keeps it. It answers only for mentioned conversations (chatReadTool.ts).
  if (!opts.slim) {
    const schema = chatReadSchema()
    tools[schema.function.name] = {
      description: schema.function.description,
      inputSchema: jsonSchema(schema.function.parameters),
    } as Tool
  }

  // The coordinator's tools. The caller withholds them in review mode
  // (`campaignCoordinator` is false there): planning a campaign starts
  // sessions that change files. A read-only *opening* turn still gets them, so
  // the coordinator can plan on its first turn.
  if (opts.campaignCoordinator) {
    for (const schema of campaignToolSchemas()) {
      tools[schema.name] = {
        description: schema.description,
        inputSchema: jsonSchema(schema.parameters),
      } as Tool
    }
  }

  tools[TODO_TOOL_NAME] = todoTool
  tools[ASK_TOOL_NAME] = askTool
  if (opts.allowSubagents && !opts.planMode) {
    // `task` points at `team` only when `team` is in this run's set: a lean
    // run that holds it back must not name a tool the model cannot call.
    const teamOffered = !opts.offerGroups || opts.offerGroups.includes('team')
    tools[TASK_TOOL_NAME] = taskTool(opts.subagentNames, {
      ...COWORK_DELEGATION,
      team: teamOffered,
    })
    tools[TEAM_TOOL_NAME] = teamTool(opts.subagentNames)
    tools[WORKFLOW_TOOL_NAME] = workflowTool(opts.subagentNames)
    tools[AWAIT_TASK_TOOL_NAME] = awaitTaskTool
    tools[TASK_STATUS_TOOL_NAME] = taskStatusTool
    tools[CANCEL_TASK_TOOL_NAME] = cancelTaskTool
    tools[ANSWER_SUBAGENT_TOOL_NAME] = answerSubagentTool
    if (!opts.spawned) tools[SPAWN_SESSION_TOOL_NAME] = spawnSessionTool
  }
  // Worktree tools move the session's write access: not in review mode, and
  // only with a project to branch from.
  if (!opts.planMode && opts.projectRoot) {
    tools[ENTER_WORKTREE_TOOL_NAME] = enterWorktreeTool
    tools[EXIT_WORKTREE_TOOL_NAME] = exitWorktreeTool
  }
  return tools
}
