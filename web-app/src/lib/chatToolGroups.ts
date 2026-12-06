/**
 * Chat's lean tool set: specialist tools held back until the conversation
 * needs them, the way Cowork does it (`coworkToolGroups.ts`).
 *
 * With Agent tools on, a plain chat offered every built-in tool, the browser
 * pane tools and the subagent tools on every request: about 9K tokens of
 * schemas before a one-word "test". Now it starts with the core set (files,
 * memory, skills, `request_access`, plus web, MCP and document tools, which
 * are never grouped) and the groups the conversation has called for. One
 * `enable_tools` tool reaches the rest; a group it opens stays offered for the
 * rest of the conversation, so the tool list does not flip between turns.
 *
 * Only what is advertised changes. Approval, the sandbox and the user's own
 * switches are decided elsewhere: a held tool is simply absent from the
 * request until its group is offered. MCP tools are never held here (the MCP
 * budget has its own `mcp_find_tools`), even when one shares a name or prefix.
 */
import { jsonSchema, type Tool } from 'ai'
import { ENABLE_TOOLS_NAME, TOOL_GROUPS } from '@/lib/coworkToolGroups'
import { TASK_TOOL_NAME } from '@/lib/coworkTools'
import {
  AWAIT_TASK_TOOL_NAME,
  CANCEL_TASK_TOOL_NAME,
  TASK_STATUS_TOOL_NAME,
} from '@/lib/coworkBackgroundTasks'

export { ENABLE_TOOLS_NAME }

export type ChatToolGroupId =
  | 'browser'
  | 'computer'
  | 'images'
  | 'host'
  | 'devops'
  | 'repo'
  | 'subagents'
  | 'extras'

type ChatGroupSpec = {
  tools: readonly string[]
  prefix?: string
  subject: string
  trigger: RegExp
}

/**
 * Cowork's groups, as chat has them: `git` joins `repo` (Cowork keeps it in
 * its core set, a chat rarely needs it), the subagent tools are a group of
 * their own, and Cowork's `team` and `messaging` do not exist in chat.
 */
export const CHAT_TOOL_GROUPS: Readonly<Record<ChatToolGroupId, ChatGroupSpec>> = {
  browser: TOOL_GROUPS.browser,
  computer: TOOL_GROUPS.computer,
  images: TOOL_GROUPS.images,
  host: TOOL_GROUPS.host,
  devops: TOOL_GROUPS.devops,
  repo: {
    ...TOOL_GROUPS.repo,
    tools: ['git', ...TOOL_GROUPS.repo.tools],
    subject: 'run git (status, log, commit, push, pull request), inspect or clone a repository',
  },
  subagents: {
    tools: [TASK_TOOL_NAME, AWAIT_TASK_TOOL_NAME, TASK_STATUS_TOOL_NAME, CANCEL_TASK_TOOL_NAME],
    subject: 'hand a job to a subagent, run several in the background and collect them',
    trigger: TOOL_GROUPS.team.trigger,
  },
  extras: TOOL_GROUPS.extras,
}

const GROUP_IDS = Object.keys(CHAT_TOOL_GROUPS) as ChatToolGroupId[]

const byName = new Map<string, ChatToolGroupId>()
for (const id of GROUP_IDS) for (const name of CHAT_TOOL_GROUPS[id].tools) byName.set(name, id)

/** The chat group a tool belongs to, or undefined for a core tool. */
export function chatGroupOf(name: string): ChatToolGroupId | undefined {
  const exact = byName.get(name)
  if (exact) return exact
  for (const id of GROUP_IDS) {
    const prefix = CHAT_TOOL_GROUPS[id].prefix
    if (prefix && name.startsWith(prefix)) return id
  }
  return undefined
}

type PartLike = {
  type?: string
  text?: string
  toolName?: string
  state?: string
  input?: unknown
  output?: unknown
}
type MessageLike = { role?: string; parts?: PartLike[] }

const toolNameOf = (p: PartLike): string | undefined =>
  p.type === 'dynamic-tool'
    ? p.toolName
    : typeof p.type === 'string' && p.type.startsWith('tool-')
      ? p.type.slice(5)
      : undefined

/** Groups a successful `enable_tools` call opened earlier in the conversation. */
function enabledGroups(messages: readonly MessageLike[]): ChatToolGroupId[] {
  const out: ChatToolGroupId[] = []
  for (const m of messages) {
    for (const p of m.parts ?? []) {
      if (toolNameOf(p) !== ENABLE_TOOLS_NAME || p.state !== 'output-available') continue
      const groups = (p.input as { groups?: unknown } | undefined)?.groups
      if (!Array.isArray(groups)) continue
      for (const g of groups) {
        if (typeof g === 'string' && g in CHAT_TOOL_GROUPS) out.push(g as ChatToolGroupId)
      }
    }
  }
  return out
}

/**
 * The groups this request offers: those a user message mentions (by subject
 * or by a tool's own name), those the conversation already called a tool of,
 * and those `enable_tools` opened. Sticky by construction: all three only grow
 * as the conversation does.
 */
export function chatGroupsToOffer(messages: readonly MessageLike[]): Set<ChatToolGroupId> {
  const userText = messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => (m.parts ?? []).map((p) => (p.type === 'text' ? (p.text ?? '') : '')))
    .join('\n')
  const words = new Set(userText.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
  const used = new Set<ChatToolGroupId | undefined>([
    ...messages.flatMap((m) => (m.parts ?? []).map(toolNameOf)).map((n) => (n ? chatGroupOf(n) : undefined)),
    ...enabledGroups(messages),
  ])
  return new Set(
    GROUP_IDS.filter(
      (id) =>
        used.has(id) ||
        CHAT_TOOL_GROUPS[id].trigger.test(userText) ||
        CHAT_TOOL_GROUPS[id].tools.some((name) => words.has(name))
    )
  )
}

export type ChatToolSplit<T> = {
  /** What the request advertises, with `enable_tools` when a group is held. */
  tools: Record<string, T | Tool>
  /** Held back, by tool name, with its group. */
  held: { name: string; group: ChatToolGroupId; tool: T }[]
  heldGroups: ChatToolGroupId[]
}

/**
 * Split chat's tool set into what this request advertises and what it holds
 * back. `offer` undefined means the lean set is off: everything is sent.
 * `isExternal` names MCP tools, which are never held here.
 */
export function splitChatTools<T>(
  tools: Record<string, T>,
  offer: ReadonlySet<ChatToolGroupId> | undefined,
  isExternal: (name: string) => boolean = () => false
): ChatToolSplit<T> {
  if (!offer) return { tools, held: [], heldGroups: [] }
  const kept: Record<string, T | Tool> = {}
  const held: ChatToolSplit<T>['held'] = []
  const heldGroups = new Set<ChatToolGroupId>()
  for (const [name, tool] of Object.entries(tools)) {
    if (name === ENABLE_TOOLS_NAME) continue
    const group = isExternal(name) ? undefined : chatGroupOf(name)
    if (group && !offer.has(group)) {
      held.push({ name, group, tool })
      heldGroups.add(group)
    } else {
      kept[name] = tool
    }
  }
  const groups = GROUP_IDS.filter((id) => heldGroups.has(id))
  if (groups.length > 0) kept[ENABLE_TOOLS_NAME] = chatEnableToolsTool(groups)
  return { tools: kept, held, heldGroups: groups }
}

/** The one tool that reaches a held group. Lists only the groups still held. */
export function chatEnableToolsTool(heldGroups: readonly ChatToolGroupId[]): Tool {
  return {
    description:
      'More tools exist than this request carries, to keep it small. Call this with the groups ' +
      'you need, then use their tools from your next step. Only load a group the task needs. ' +
      'Groups: ' +
      heldGroups.map((id) => `${id}: ${CHAT_TOOL_GROUPS[id].subject}`).join('; ') +
      '.',
    inputSchema: jsonSchema({
      type: 'object',
      properties: {
        groups: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', enum: [...heldGroups] },
        },
      },
      required: ['groups'],
      additionalProperties: false,
    }),
  } as Tool
}

// The groups each conversation's last request held, for answering its
// `enable_tools` call. Set by the transport when it builds the request.
const heldByThread = new Map<string, ChatToolGroupId[]>()

export function recordChatHeldGroups(threadId: string | undefined, groups: ChatToolGroupId[]): void {
  if (!threadId) return
  if (groups.length > 0) heldByThread.set(threadId, groups)
  else heldByThread.delete(threadId)
}

/**
 * Answer a chat's `enable_tools` call. Nothing is loaded here: the next
 * request reads this successful call from the conversation and offers the
 * groups it names (`chatGroupsToOffer`).
 */
export function runChatEnableTools(
  threadId: string,
  input: unknown
): { content?: string; error?: string } {
  const held = heldByThread.get(threadId) ?? []
  const raw = (input as { groups?: unknown } | null)?.groups
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: '`enable_tools` needs `groups`, a non-empty list of group names.' }
  }
  const groups: ChatToolGroupId[] = []
  for (const g of raw) {
    if (typeof g !== 'string' || !(g in CHAT_TOOL_GROUPS)) {
      return { error: `Unknown group '${String(g)}'. Choose from: ${held.join(', ') || 'none left'}.` }
    }
    if (!held.includes(g as ChatToolGroupId)) {
      return {
        error: `Group '${g}' is not held back in this conversation: its tools are either already available or turned off in Settings.`,
      }
    }
    if (!groups.includes(g as ChatToolGroupId)) groups.push(g as ChatToolGroupId)
  }
  const names = groups
    .map((id) => `${id} (${CHAT_TOOL_GROUPS[id].subject})`)
    .join(', ')
  return { content: `Loaded: ${names}. Their tools are available from your next step.` }
}
