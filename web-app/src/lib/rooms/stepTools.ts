/**
 * Which of a participant's tools each step of its turn sends.
 *
 * Full access is forty tools, 16,000 tokens of definitions: no turn with them
 * was ever sent in a window of 16,384. Where a small window has no room for all
 * of the app's own tools they are offered by subject, as in a chat, and the rest
 * waits behind `enable_tools`. The tools of MCP servers keep to their share in
 * any window and wait behind `mcp_find_tools`.
 */
import type { Tool } from 'ai'
import { useLeanToolsConfig } from '@/hooks/useLeanToolsConfig'
import { useMCPServers } from '@/hooks/useMCPServers'
import {
  CHAT_TOOL_GROUPS,
  ENABLE_TOOLS_NAME,
  chatEnableToolsTool,
  chatGroupsToOffer,
  fitChatTools,
  groupsAmong,
  recordChatHeldGroups,
  runChatEnableTools,
  splitChatTools,
} from '@/lib/chatToolGroups'
import { estimateTokens } from '@/lib/context-manager'
import { replyReserveFor } from '@/lib/coworkBudget'
import { toolsForWindow } from '@/lib/leanTools'
import {
  MCP_FIND_TOOLS_NAME,
  budgetMcpTools,
  resetMcpDeck,
  runMcpFindTools,
  type McpBudgetOptions,
} from '@/lib/mcp-orchestrator/tool-budget'
import { smallWindowOf } from '@/lib/smallContext'
import { roomToTalk } from '@/lib/toolRoom'
import { outputReserveTokens, type PromptMessage } from './context'
import { roomMcpServerOf } from './roomTools'
import { estimateToolTokens, roomForResults } from './stepContext'

type Tools = Record<string, Tool>
type Execute = (input: unknown, options: unknown) => unknown

export type StepTools = {
  /** Every tool a step of the turn may send. */
  tools: Tools
  /** Those the next step sends; undefined for all of them. */
  active: () => string[] | undefined
  done: () => void
}

type Turn = {
  /** The model's window; 0 where it is unknown. */
  window: number
  system: string
  messages: PromptMessage[]
  maxOutputTokens: number
  /** How many tools the provider takes in one request. */
  most: number
}

const isMcp = (name: string) => !!roomMcpServerOf(name)
const isMeta = (name: string) => name === ENABLE_TOOLS_NAME || name === MCP_FIND_TOOLS_NAME
const isFileTool = (name: string) => CHAT_TOOL_GROUPS.files.tools.includes(name)
const pick = (tools: Tools, wanted: (name: string) => boolean): Tools =>
  Object.fromEntries(Object.entries(tools).filter(([name]) => wanted(name)))
const running = (tool: Tool, execute: Execute) => ({ ...tool, execute }) as Tool

/** Undefined where the window has no room for any of the tools in `all`. */
export function planStepTools(all: Tools, turn: Turn): StepTools | undefined {
  const { window, messages, most } = turn
  const key = `room:${Date.now()}:${Math.random().toString(36).slice(2)}`
  const prompt = estimateTokens(turn.system)
  const small =
    window > 0 ? smallWindowOf(useLeanToolsConfig.getState().smallContextMode, window) : undefined
  const mcp = pick(all, isMcp)
  const own = pick(all, (name) => !isMcp(name))
  const lean = toolsForWindow(own, window, true, true)
  const loader = chatEnableToolsTool(groupsAmong(Object.keys(own)))
  const budgeted = (tools: Tools, options: McpBudgetOptions) =>
    budgetMcpTools(tools, roomMcpServerOf, key, window, messages, {
      routed: useMCPServers.getState().settings.enableSmartToolRouting,
      ...options,
    }) as Tools

  // What tools may take beside the reply, the discussion and what they bring back.
  const room =
    window -
    outputReserveTokens(window, turn.maxOutputTokens) -
    prompt -
    roomToTalk(window) -
    roomForResults(window)
  // No server's tools take the place of those that read the files.
  const files = pick(own, isFileTool)
  const forMcp =
    room -
    (Object.keys(files).length ? estimateToolTokens({ ...files, [ENABLE_TOOLS_NAME]: loader }) : 0)
  const reply = replyReserveFor(window)
  const theirs = (others = 0) =>
    budgeted(mcp, { most: most - others, prompt: () => window - reply - forMcp, upTo: window - reply })

  /** What the turn called: the tools it works with stay longest. */
  const calls: { type: string; state?: string; input?: unknown }[] = []
  const talk = [
    { role: 'user', parts: [{ type: 'text', text: messages.map((m) => m.content).join('\n') }] },
    { role: 'assistant', parts: calls },
  ]
  const ownWithin = (left: number): Tools => {
    const whole = [own, lean].find((tools) => estimateToolTokens(tools) <= left)
    if (whole) {
      recordChatHeldGroups(key, [])
      return whole
    }
    const { tools, heldGroups, hasRoomFor } = fitChatTools(
      splitChatTools(lean, chatGroupsToOffer(talk)),
      talk,
      { tiny: small === 'tiny', room: left, most: left }
    )
    recordChatHeldGroups(key, heldGroups, hasRoomFor)
    return tools
  }
  const sent = (): Tools => {
    if (!small) return budgeted(all, { most, prompt: () => prompt })
    let servers = theirs()
    const ours = ownWithin(room - estimateToolTokens(servers))
    const count = Object.keys(ours).length
    if (count + Object.keys(servers).length > most) servers = theirs(count)
    return { ...ours, ...servers }
  }

  const done = () => {
    resetMcpDeck(key)
    recordChatHeldGroups(key, [])
  }
  const first = Object.keys(sent())
  const opens = Object.entries(mcp).some(([name, tool]) => estimateToolTokens({ [name]: tool }) <= forMcp)
  if (small && first.every(isMeta) && !opens) {
    done()
    return undefined
  }
  if (!first.some(isMeta) && first.length === Object.keys(all).length) {
    return { tools: all, active: () => undefined, done }
  }

  const tools = { ...all }
  if (small) {
    for (const [name, tool] of Object.entries(own)) {
      const execute = tool.execute as Execute | undefined
      if (!execute) continue
      tools[name] = running(tool, (input, options) => {
        calls.push({ type: `tool-${name}` })
        return execute(input, options)
      })
    }
    tools[ENABLE_TOOLS_NAME] = running(loader, async (input) => {
      const { content, error } = runChatEnableTools(key, input)
      if (error) return `ERROR: ${error}`
      calls.push({ type: `tool-${ENABLE_TOOLS_NAME}`, state: 'output-available', input })
      return content
    })
  }
  const finder = sent()[MCP_FIND_TOOLS_NAME]
  if (finder) {
    tools[MCP_FIND_TOOLS_NAME] = running(finder, async (input) => runMcpFindTools(key, input).output)
  }
  return {
    tools,
    // Worked out for every step: a tool the model asked for takes the place of others.
    active: () => {
      const names = Object.keys(sent())
      const loaders = names.filter(isMeta)
      const others = names.filter((name) => !isMeta(name))
      return [...others.slice(0, Math.max(0, most - loaders.length)), ...loaders]
    },
    done,
  }
}
