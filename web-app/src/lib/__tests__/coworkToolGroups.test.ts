import { describe, expect, it, vi } from 'vitest'

vi.mock('@janhq/tauri-plugin-websearch-api', () => ({
  webSearch: vi.fn(),
  webFetch: vi.fn(),
  imageSearch: vi.fn(),
}))

import {
  ENABLE_TOOLS_NAME,
  enableToolsTool,
  groupOf,
  groupsInUse,
  groupsToOffer,
  offerSignature,
  parseEnableRequest,
  splitToolGroups,
  TOOL_GROUPS,
} from '../coworkToolGroups'
import { coworkToolsFromSchemas } from '../coworkTools'
import { estimateToolTokens } from '../context-manager'

const user = (text: string) => ({ role: 'user', parts: [{ type: 'text', text }] })
const called = (name: string) => ({ role: 'assistant', parts: [{ type: `tool-${name}` }] })

describe('groupsToOffer', () => {
  it('offers nothing for a plain message', () => {
    expect(groupsToOffer({ text: 'test' })).toEqual([])
  })

  it('offers a group once the opening message mentions its subject', () => {
    expect(groupsToOffer({ text: 'open the website and click login' })).toContain('browser')
    expect(groupsToOffer({ text: 'run these three reviewers in parallel' })).toContain('team')
    expect(groupsToOffer({ text: 'why is my docker container down' })).toContain('devops')
    // RQA-006: naming the tool itself offers its group.
    expect(groupsToOffer({ text: 'run the tests with host_build (program npm)' })).toContain('devops')
    expect(groupsToOffer({ text: 'check it with git_inspect' })).toContain('repo')
  })

  it('keeps a group once the session used it, so the prefix does not flip', () => {
    const out = groupsToOffer({ text: 'thanks', history: [user('hi'), called('browser')] })
    expect(out).toEqual(['browser'])
    // Earlier user turns count too.
    expect(groupsToOffer({ text: 'ok', history: [user('check the browser')] })).toContain('browser')
  })

  it('offers messaging to a run another session started', () => {
    expect(groupsToOffer({ text: 'hello', fromSession: true })).toContain('messaging')
  })
})

describe('splitToolGroups', () => {
  const tools = {
    read: 1,
    bash: 2,
    browser: 3,
    browser_click: 4,
    team: 5,
    send_message: 6,
    host_query: 7,
  }

  it('holds back every group nothing asked for and keeps the core', () => {
    const { lean, held, heldGroups } = splitToolGroups(tools, new Set())
    expect(Object.keys(lean)).toEqual(['read', 'bash'])
    expect(Object.keys(held).sort()).toEqual(
      ['browser', 'browser_click', 'host_query', 'send_message', 'team'].sort()
    )
    expect(heldGroups).toEqual(['browser', 'team', 'messaging', 'host'])
  })

  it('still gives a run that needs the browser the browser, every browser tool', () => {
    const { lean, heldGroups } = splitToolGroups(tools, new Set(['browser']))
    expect(lean).toHaveProperty('browser')
    expect(lean).toHaveProperty('browser_click')
    expect(heldGroups).not.toContain('browser')
  })

  it('advertises everything when lean is off', () => {
    const out = splitToolGroups(tools, undefined)
    expect(out.lean).toBe(tools)
    expect(out.heldGroups).toEqual([])
  })

  it('puts the offered groups in the signature, so a different set is a different prefix', () => {
    expect(offerSignature(new Set(['browser']))).not.toBe(offerSignature(new Set()))
    expect(offerSignature(undefined)).toBe('full')
    expect(offerSignature(new Set(['team', 'browser']))).toBe(offerSignature(new Set(['browser', 'team'])))
  })
})

/**
 * The core set alone is about 11K tokens, so a run on a local model with a 16K
 * window was refused a few steps in, and one with a project folder at once.
 */
describe('a small window', () => {
  const tools = {
    read: 1,
    bash: 1,
    ask: 1,
    todo: 1,
    skill_read: 1,
    web_search: 1,
    browser: 1,
    task: 1,
    workflow: 1,
    await_task: 1,
    spawn_session: 1,
    chat_read: 1,
    campaign_plan: 1,
    git: 1,
    enter_worktree: 1,
    memory_write: 1,
    show_widget: 1,
    image_search: 1,
  }

  it('starts with what any task needs and holds the rest of the core set back', () => {
    const { lean, held, heldGroups } = splitToolGroups(tools, new Set(), { level: 'small' })
    expect(Object.keys(lean)).toEqual(['read', 'bash', 'ask', 'todo', 'skill_read', 'web_search'])
    expect(Object.keys(held)).toHaveLength(12)
    expect(heldGroups).toEqual(
      expect.arrayContaining(['browser', 'subagents', 'sessions', 'campaign', 'git', 'memory', 'widgets'])
    )
  })

  it('leaves the core set alone in every other window', () => {
    const { lean, heldGroups } = splitToolGroups(tools, new Set())
    expect(Object.keys(lean)).toEqual(Object.keys(tools).filter((n) => n !== 'browser'))
    expect(heldGroups).toEqual(['browser'])
  })

  it('gives a run the tools its request or its session calls for', () => {
    const offered = (text: string) => groupsToOffer({ text })
    expect(offered('fix the typo, then commit and push')).toContain('git')
    expect(offered('have two agents look at this in parallel')).toContain('subagents')
    expect(offered('I want to run this as a Flint campaign')).toContain('campaign')
    expect(offered('remember that I use yarn')).toContain('memory')
    expect(offered('draw a chart of the results')).toContain('widgets')
    expect(offered('<conversation-mention id="t1">')).toContain('sessions')
    expect(groupsToOffer({ text: 'go on', history: [called('task')] })).toContain('subagents')
    const { lean } = splitToolGroups(tools, new Set(offered('commit and push')), { level: 'small' })
    expect(lean).toHaveProperty('git')
    expect(lean).not.toHaveProperty('task')
  })

  // In 8K the instructions and those six took 7,400 tokens: nothing could be asked.
  it('keeps only files, shell and questions where the window is tiny', () => {
    const { lean, heldGroups } = splitToolGroups(tools, new Set(), { level: 'tiny' })
    expect(Object.keys(lean)).toEqual(['read', 'bash', 'ask'])
    expect(heldGroups).toEqual(expect.arrayContaining(['web', 'todo', 'skills', 'git']))
    const wanted = groupsToOffer({ text: 'search the web for the price, and use the deploy skill' })
    expect(Object.keys(splitToolGroups(tools, new Set(wanted), { level: 'tiny' }).lean)).toEqual(
      ['read', 'bash', 'ask', 'skill_read', 'web_search']
    )
    expect(groupsToOffer({ text: 'read C:/work/notes.txt' })).toContain('access')
    expect(groupsToOffer({ text: 'and what does ~/.bashrc say' })).toContain('access')
  })
})

/**
 * A feature request of fifty words mentions ten subjects. The tools of all of
 * them came to 17,000 tokens, and a 16K model refused the first message.
 */
describe('a small window with no room for every tool a request mentions', () => {
  const tool = (tokens: number) => ({ description: 'x'.repeat(Math.round(tokens * 3.5)) })
  const tools = {
    read: tool(1000),
    bash: tool(1000),
    browser: tool(2000),
    host_query: tool(1900),
    git: tool(900),
    memory_write: tool(400),
  }
  const all = new Set(['browser', 'host', 'git', 'memory'] as const)
  const kept = (room: number, inUse: ('browser' | 'host' | 'git')[] = []) =>
    Object.keys(splitToolGroups(tools, all, { level: 'small', room, inUse }).lean)

  it('starts with as many as leave room for the conversation', () => {
    expect(kept(10_000)).toEqual(Object.keys(tools))
    expect(kept(5500)).toEqual(['read', 'bash', 'host_query', 'git', 'memory_write'])
    expect(kept(3500)).toEqual(['read', 'bash', 'git', 'memory_write'])
    expect(kept(2500)).toEqual(['read', 'bash', 'memory_write'])
    // What any task needs always goes along.
    expect(kept(100)).toEqual(['read', 'bash'])
  })

  it('says how to load the others', () => {
    const { heldGroups } = splitToolGroups(tools, all, { level: 'small', room: 3500 })
    expect(heldGroups).toEqual(['browser', 'host'])
  })

  it('lets go last of what the session has worked with', () => {
    expect(kept(4500, ['browser'])).toEqual(['read', 'bash', 'browser', 'memory_write'])
    expect(groupsInUse([user('look at the browser'), called('host_query')])).toEqual(['host'])
  })
})

describe('the messaging group', () => {
  it('is not called for by "tell me", which most requests say', () => {
    expect(groupsToOffer({ text: 'Read it back and tell me how many lines it has.' })).toEqual([])
    expect(groupsToOffer({ text: 'Tell us what you changed' })).toEqual([])
    expect(groupsToOffer({ text: 'tell the planner I am done' })).toContain('messaging')
  })
})

describe('enable_tools', () => {
  it('lists only the groups still held', () => {
    const tool = enableToolsTool(['team', 'browser']) as { description: string }
    expect(tool.description).toContain('team:')
    expect(tool.description).toContain('browser:')
    expect(tool.description).not.toContain('messaging:')
  })

  it('accepts a held group and refuses unknown or absent ones with a reason', () => {
    expect(parseEnableRequest({ groups: ['team'] }, ['team'], new Set())).toEqual({ groups: ['team'] })
    expect(parseEnableRequest({ groups: ['nope'] }, ['team'], new Set())).toMatch(/Unknown group/)
    // A group with no tools in this run (off in Settings or plan mode) is not
    // a way around that switch.
    expect(parseEnableRequest({ groups: ['browser'] }, ['team'], new Set())).toMatch(/no tools in this run/)
    expect(parseEnableRequest({}, ['team'], new Set())).toMatch(/needs `groups`/)
  })

  it('every group tool maps back to its group', () => {
    for (const [id, spec] of Object.entries(TOOL_GROUPS)) {
      for (const name of spec.tools) expect(groupOf(name)).toBe(id)
    }
    expect(groupOf('read')).toBeUndefined()
    expect(groupOf('browser_type')).toBe('browser')
  })
})

/**
 * Cost of the tools the web layer builds itself (the Rust-side ones are in
 * `context_cost_report`, tauri-plugin-agent-tools). Run with
 * `yarn vitest run coworkToolGroups` for the figures.
 */
describe('client tool cost', () => {
  it('prints what the lean set saves among the tools Cowork builds itself', () => {
    const full = coworkToolsFromSchemas([], {
      planMode: false,
      webSearch: true,
      allowSubagents: true,
      subagentNames: ['researcher'],
    })
    const cost = (set: Record<string, unknown>) =>
      Object.entries(set).reduce((n, [name, t]) => n + estimateToolTokens(name, t), 0)
    const { lean, heldGroups } = splitToolGroups(full, new Set())
    const withMeta = { ...lean, [ENABLE_TOOLS_NAME]: enableToolsTool(heldGroups) }
    console.log(
      `client tools: full ${cost(full)} tokens, lean ${cost(withMeta)} tokens ` +
        `(enable_tools ${estimateToolTokens(ENABLE_TOOLS_NAME, enableToolsTool(heldGroups))})`
    )
    expect(cost(withMeta)).toBeLessThan(cost(full))
    expect(lean).toHaveProperty('task')
    expect(lean).toHaveProperty('ask')
    expect(full).toHaveProperty('team')
    expect(lean).not.toHaveProperty('team')
  })
})

describe('enable_tools follow-ups', () => {
  it('says a group already advertised is available, not that it has no tools', () => {
    const msg = parseEnableRequest({ groups: ['browser'] }, ['team'], new Set(), new Set(['browser']))
    expect(msg).toMatch(/already available/)
  })

  it('a successful enable_tools call in history keeps the group offered', () => {
    const history = [
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool-enable_tools',
            state: 'output-available',
            input: { groups: ['team'] },
            output: 'Loaded 1 tools: team.',
          },
        ],
      },
    ]
    expect(groupsToOffer({ text: '', history } as never)).toContain('team')
    const failed = [
      {
        role: 'assistant',
        parts: [
          { type: 'tool-enable_tools', state: 'output-available', input: { groups: ['team'] }, output: 'ERROR: x' },
        ],
      },
    ]
    expect(groupsToOffer({ text: '', history: failed } as never)).not.toContain('team')
  })

  it('an activated skill that names a subject offers its group', () => {
    expect(groupsToOffer({ text: 'hi', skillText: 'Use docker compose to build' })).toContain('devops')
  })
})
