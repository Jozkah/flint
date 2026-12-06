import { describe, expect, it } from 'vitest'
import builtin from '../../../../src-tauri/plugins/tauri-plugin-agent-tools/src/tools/schemas/builtin.json'
import { AGENT_TOOL_NAMES } from '../agentTools'
import { BROWSER_TOOL_NAMES } from '../browserAgent'
import { SESSION_MESSAGING_TOOLS } from '../sessionMessagingTools'
import { estimateToolTokens } from '../context-manager'
import {
  ENABLE_TOOLS_NAME,
  chatGroupOf,
  chatGroupsToOffer,
  recordChatHeldGroups,
  runChatEnableTools,
  splitChatTools,
} from '../chatToolGroups'

const user = (text: string) => ({ role: 'user', parts: [{ type: 'text', text }] })

const tools = {
  read: 1,
  memory_read: 2,
  request_access: 3,
  web_search: 4,
  git: 5,
  host_powershell: 6,
  browser_click: 7,
  browser: 8,
  task: 9,
  await_task: 10,
  image_gen: 11,
}

describe('chatGroupOf', () => {
  it('groups the specialist tools and leaves the core set alone', () => {
    expect(chatGroupOf('git')).toBe('repo')
    expect(chatGroupOf('browser_click')).toBe('browser')
    expect(chatGroupOf('await_task')).toBe('subagents')
    expect(chatGroupOf('host_powershell')).toBe('host')
    expect(chatGroupOf('image_gen')).toBe('images')
    for (const core of ['read', 'edit', 'bash', 'memory_read', 'skill_read', 'request_access', 'web_search']) {
      expect(chatGroupOf(core)).toBeUndefined()
    }
  })
})

describe('splitChatTools', () => {
  it('sends only the core set and enable_tools for a plain "test"', () => {
    const split = splitChatTools(tools, chatGroupsToOffer([user('test')]))
    expect(Object.keys(split.tools)).toEqual([
      'read',
      'memory_read',
      'request_access',
      'web_search',
      ENABLE_TOOLS_NAME,
    ])
    expect(split.heldGroups).toEqual(['browser', 'images', 'host', 'repo', 'subagents'])
  })

  it('offers a group the user mentions', () => {
    const split = splitChatTools(tools, chatGroupsToOffer([user('commit this to the repo')]))
    expect(split.tools).toHaveProperty('git')
    expect(split.tools).not.toHaveProperty('browser_click')
  })

  it('keeps a group the conversation already used', () => {
    const called = { role: 'assistant', parts: [{ type: 'tool-browser_click', state: 'output-available' }] }
    const split = splitChatTools(tools, chatGroupsToOffer([user('hi'), called]))
    expect(split.tools).toHaveProperty('browser')
    expect(split.tools).toHaveProperty('browser_click')
  })

  it('offers a group a successful enable_tools call opened, not a failed one', () => {
    const enabled = (state: string) => ({
      role: 'assistant',
      parts: [{ type: `tool-${ENABLE_TOOLS_NAME}`, state, input: { groups: ['subagents'] } }],
    })
    expect(chatGroupsToOffer([user('hi'), enabled('output-available')]).has('subagents')).toBe(true)
    expect(chatGroupsToOffer([user('hi'), enabled('output-error')]).has('subagents')).toBe(false)
  })

  it('never holds an MCP tool, and sends everything when lean is off', () => {
    const split = splitChatTools(tools, chatGroupsToOffer([user('test')]), (n) => n === 'browser_click')
    expect(split.tools).toHaveProperty('browser_click')
    expect(splitChatTools(tools, undefined).tools).toBe(tools)
  })

  it('adds no enable_tools when nothing is held', () => {
    const split = splitChatTools({ read: 1, web_search: 2 }, chatGroupsToOffer([user('test')]))
    expect(Object.keys(split.tools)).toEqual(['read', 'web_search'])
  })
})

describe('runChatEnableTools', () => {
  it('accepts held groups and refuses the rest', () => {
    recordChatHeldGroups('t1', ['browser', 'repo'])
    expect(runChatEnableTools('t1', { groups: ['repo'] })).toEqual({
      content: expect.stringContaining('Loaded: repo'),
    })
    expect(runChatEnableTools('t1', { groups: ['host'] })).toHaveProperty('error')
    expect(runChatEnableTools('t1', { groups: ['nope'] })).toHaveProperty('error')
    expect(runChatEnableTools('t1', {})).toHaveProperty('error')
  })
})

describe('a plain chat with the agent tools on', () => {
  // The built-in schemas chat offers (agentTools.ts), plus the browser pane
  // and subagent tools by name: what a one-word "test" used to carry.
  const schemas = (builtin as { function: { name: string; description: string; parameters: unknown } }[])
    .map((s) => s.function)
    .filter((f) => AGENT_TOOL_NAMES.has(f.name) && !SESSION_MESSAGING_TOOLS.has(f.name))
  const all: Record<string, { description: string; inputSchema: unknown }> = {}
  for (const f of schemas) all[f.name] = { description: f.description, inputSchema: f.parameters }
  for (const name of [...BROWSER_TOOL_NAMES, 'task', 'await_task', 'task_status', 'cancel_task']) {
    all[name] ??= { description: name, inputSchema: {} }
  }
  const tokens = (set: Record<string, unknown>) =>
    Object.entries(set).reduce((n, [name, schema]) => n + estimateToolTokens(name, schema), 0)

  it('carries under a third of the tool schemas it used to', () => {
    const before = tokens(all)
    const after = tokens(splitChatTools(all, chatGroupsToOffer([user('test')])).tools)
    // About 14K before and 4.4K after (bash included) when this was written.
    expect(after).toBeLessThan(before / 3)
    expect(after).toBeLessThan(5_000)
  })
})
