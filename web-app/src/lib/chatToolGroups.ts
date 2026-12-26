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
 * The core set alone takes 6,000 tokens, more than a model running in 4K has.
 * In a small window only as many groups are offered as there is room for
 * (`fitChatTools`), the core ones among them, and the rest waits as well.
 *
 * Only what is advertised changes. Approval, the sandbox and the user's own
 * switches are decided elsewhere: a held tool is simply absent from the
 * request until its group is offered. MCP tools are never held here (the MCP
 * budget has its own `mcp_find_tools`), even when one shares a name or prefix.
 */
import { jsonSchema, type Tool } from 'ai'
import { estimateToolSchemaTokens } from '@/lib/context-manager'
import { ENABLE_TOOLS_NAME, TOOL_GROUPS } from '@/lib/coworkToolGroups'
import { TASK_TOOL_NAME } from '@/lib/coworkTools'
import { KEPT_FOR, groupsThatFit } from '@/lib/toolRoom'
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
  | CoreGroupId

/** The core set by subject, for a window without room for all of it. */
type CoreGroupId = 'shell' | 'web' | 'access' | 'memory' | 'skills' | 'edit' | 'files'

type ChatGroupSpec = {
  tools: readonly string[]
  prefix?: string
  subject: string
  /** An unmentioned core group is offered all the same, so not each has one. */
  trigger?: RegExp
}

/**
 * Cowork's groups, as chat has them: `git` joins `repo` (Cowork keeps it in
 * its core set, a chat rarely needs it), the subagent tools are a group of
 * their own, and Cowork's `team` and `messaging` do not exist in chat.
 */
const SPECIALIST_GROUPS: Readonly<Record<Exclude<ChatToolGroupId, CoreGroupId>, ChatGroupSpec>> = {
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

const CORE_GROUPS: Readonly<
  Record<
    CoreGroupId,
    ChatGroupSpec & {
      /** The higher, the longer it is offered where there is no room for all. */
      rank: number
      /** Waits in a tiny window until the conversation calls for it. */
      extra?: true
    }
  >
> = {
  shell: { tools: ['bash'], subject: 'run commands', rank: 1 },
  web: { ...TOOL_GROUPS.web, rank: 2, extra: true },
  access: { ...TOOL_GROUPS.access, rank: 2, extra: true },
  memory: { ...TOOL_GROUPS.memory, rank: 2, extra: true },
  skills: { ...TOOL_GROUPS.skills, rank: 2, extra: true },
  edit: { tools: ['write', 'edit'], subject: 'create and change files', rank: 3 },
  files: { tools: ['read', 'ls', 'find', 'grep'], subject: 'read and search files', rank: 4 },
}

export const CHAT_TOOL_GROUPS: Readonly<Record<ChatToolGroupId, ChatGroupSpec>> = {
  ...SPECIALIST_GROUPS,
  ...CORE_GROUPS,
}

const isCore = (id: ChatToolGroupId): id is CoreGroupId => id in CORE_GROUPS

const GROUP_IDS = Object.keys(CHAT_TOOL_GROUPS) as ChatToolGroupId[]

const byName = new Map<string, ChatToolGroupId>()
for (const id of GROUP_IDS) for (const name of CHAT_TOOL_GROUPS[id].tools) byName.set(name, id)

/** The specialist group a tool belongs to, or undefined for a core tool. */
export function chatGroupOf(name: string): ChatToolGroupId | undefined {
  const id = groupOf(name)
  return id && !isCore(id) ? id : undefined
}

function groupOf(name: string): ChatToolGroupId | undefined {
  const exact = byName.get(name)
  if (exact) return exact
  for (const id of GROUP_IDS) {
    const prefix = CHAT_TOOL_GROUPS[id].prefix
    if (prefix && name.startsWith(prefix)) return id
  }
  return undefined
}

/** The groups that tools of these names belong to. */
export const groupsAmong = (names: readonly string[]): ChatToolGroupId[] => {
  const present = new Set(names.map(groupOf))
  return GROUP_IDS.filter((id) => present.has(id))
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

/**
 * The groups the conversation called a tool of or opened with a successful
 * `enable_tools` call, the latest last.
 */
function groupsInUse(messages: readonly MessageLike[]): ChatToolGroupId[] {
  const used = new Set<ChatToolGroupId>()
  const uses = (id: unknown) => {
    if (typeof id !== 'string' || !(id in CHAT_TOOL_GROUPS)) return
    used.delete(id as ChatToolGroupId)
    used.add(id as ChatToolGroupId)
  }
  for (const p of messages.flatMap((m) => m.parts ?? [])) {
    const name = toolNameOf(p)
    if (name) uses(groupOf(name))
    if (name !== ENABLE_TOOLS_NAME || p.state !== 'output-available') continue
    const groups = (p.input as { groups?: unknown } | undefined)?.groups
    if (Array.isArray(groups)) groups.forEach(uses)
  }
  return [...used]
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
  const used = new Set(groupsInUse(messages))
  return new Set(
    GROUP_IDS.filter(
      (id) =>
        used.has(id) ||
        CHAT_TOOL_GROUPS[id].trigger?.test(userText) ||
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

/** What a small window has for the app's own tools, in tokens. */
export type ChatToolRoom = {
  /** The window is so small that web, access, memory and skills wait until they are called for. */
  tiny: boolean
  /** Beside the instructions, the conversation and the reply. */
  room: number
  /** The same for what the conversation works with: only the least is kept from it. */
  most: number
  /** What the last request offered. It stays where only a few tokens are missing for it. */
  before?: ReadonlySet<ChatToolGroupId>
}

export type FittedChatTools<T> = ChatToolSplit<T> & {
  offered: ReadonlySet<ChatToolGroupId>
  /** Whether these held groups fit when all the others give way to them. */
  hasRoomFor: (groups: readonly ChatToolGroupId[]) => boolean
}

const sum = (sizes: Iterable<number>) => [...sizes].reduce((total, size) => total + size, 0)

/**
 * Holds back what a small window has no room for of the tools in `split`.
 *
 * What the conversation works with stays longest, the latest above all: the
 * model has just asked for it. Then come files, changes to them and the rest of
 * the core set, and last the groups a message only mentions.
 */
export function fitChatTools<T>(
  split: ChatToolSplit<T>,
  messages: readonly MessageLike[],
  { tiny, room, most, before }: ChatToolRoom,
  isExternal: (name: string) => boolean = () => false
): FittedChatTools<T> {
  const groupIn = (name: string) =>
    name === ENABLE_TOOLS_NAME || isExternal(name) ? undefined : groupOf(name)
  const sizes = new Map<ChatToolGroupId, number>()
  const heldSizes = new Map<ChatToolGroupId, number>()
  let fixed = 0
  const weigh = (into: typeof sizes, id: ChatToolGroupId, name: string, tool: unknown) =>
    into.set(id, (into.get(id) ?? 0) + estimateToolSchemaTokens({ [name]: tool as Tool }))
  for (const [name, tool] of Object.entries(split.tools)) {
    const id = groupIn(name)
    if (id) weigh(sizes, id, name, tool)
    else if (name !== ENABLE_TOOLS_NAME && !isExternal(name))
      fixed += estimateToolSchemaTokens({ [name]: tool as Tool })
  }
  for (const { name, group, tool } of split.held) weigh(heldSizes, group, name, tool)
  const all = GROUP_IDS.filter((id) => sizes.has(id) || heldSizes.has(id))
  fixed += estimateToolSchemaTokens({ [ENABLE_TOOLS_NAME]: chatEnableToolsTool(all) })

  const called = chatGroupsToOffer(messages)
  const inUse = groupsInUse(messages)
  const those = (wanted: (id: ChatToolGroupId) => boolean) =>
    new Map([...sizes].filter(([id]) => wanted(id)))
  const works = those((id) => inUse.includes(id))
  const others = those(
    (id) => !works.has(id) && (!tiny || !isCore(id) || !CORE_GROUPS[id].extra || called.has(id))
  )
  const kept = groupsThatFit(works, most - fixed, (id) => inUse.indexOf(id))
  const left = room - fixed - sum([...kept].map((id) => sizes.get(id)!))
  const fitting = (more: number) =>
    new Set([
      ...kept,
      ...groupsThatFit(others, left + more, (id) => (isCore(id) ? CORE_GROUPS[id].rank : 0)),
    ])
  const generous = fitting(KEPT_FOR)
  const same = before?.size === generous.size && [...generous].every((id) => before.has(id))
  const offered = same ? generous : fitting(0)

  const tools: Record<string, T | Tool> = {}
  const held = [...split.held]
  for (const [name, tool] of Object.entries(split.tools)) {
    const group = groupIn(name)
    if (name === ENABLE_TOOLS_NAME) continue
    if (!group || offered.has(group)) tools[name] = tool
    else {
      held.push({ name, group, tool: tool as T })
      weigh(heldSizes, group, name, tool)
    }
  }
  const heldGroups = GROUP_IDS.filter((id) => heldSizes.has(id))
  if (heldGroups.length > 0) tools[ENABLE_TOOLS_NAME] = chatEnableToolsTool(heldGroups)
  return {
    tools,
    held,
    heldGroups,
    offered,
    hasRoomFor: (groups) => fixed + sum(groups.map((id) => heldSizes.get(id) ?? 0)) <= most,
  }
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
const heldByThread = new Map<
  string,
  { groups: ChatToolGroupId[]; hasRoomFor?: FittedChatTools<unknown>['hasRoomFor'] }
>()

export function recordChatHeldGroups(
  threadId: string | undefined,
  groups: ChatToolGroupId[],
  hasRoomFor?: FittedChatTools<unknown>['hasRoomFor']
): void {
  if (!threadId) return
  if (groups.length > 0) heldByThread.set(threadId, { groups, hasRoomFor })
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
  const { groups: held, hasRoomFor } = heldByThread.get(threadId) ?? { groups: [] }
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
  if (hasRoomFor && !hasRoomFor(groups)) {
    return {
      error:
        `Not loaded: ${groups.join(', ')}. This model's context window has no room for tools of ` +
        'this size beside the work itself. Ask for fewer groups, or go on with the tools you have.',
    }
  }
  const names = groups
    .map((id) => `${id} (${CHAT_TOOL_GROUPS[id].subject})`)
    .join(', ')
  return { content: `Loaded: ${names}. Their tools are available from your next step.` }
}
