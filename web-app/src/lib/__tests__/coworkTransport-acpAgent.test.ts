/**
 * An external agent in a Cowork session works in the run's folder, and its
 * permission questions are answered without asking only in Auto and Bypass.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/agentTools', () => ({ sandboxEnforces: vi.fn(() => true) }))

import { CoworkChatTransport } from '../coworkTransport'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'

const config = {
  planMode: false,
  webSearch: false,
  subagentNames: [],
  allowSubagents: false,
  workspacePath: '/sandbox/sessions/s1',
  readOnlyFolder: '/work/api-worktree',
  projectRoot: '/work/api',
}

const settings = (t: CoworkChatTransport) =>
  (t as unknown as {
    acpTurnSettings(): { cwd?: string | null; autoAllow?: boolean; hostTools?: { name: string }[]; onHostTool?: unknown }
  }).acpTurnSettings()

const withMode = (mode: string) =>
  useCoworkSessions.setState({ sessions: [{ id: 's1', mode }] } as never)

describe('an external agent in a Cowork session', () => {
  it('works in the folder the run reads (the worktree, when there is one)', () => {
    withMode('ask')
    expect(settings(new CoworkChatTransport('s1', config)).cwd).toBe('/work/api-worktree')
    expect(
      settings(new CoworkChatTransport('s1', { ...config, readOnlyFolder: null })).cwd
    ).toBe('/work/api')
  })

  it('asks in Review and Ask, and answers itself in Auto and Bypass', () => {
    const t = new CoworkChatTransport('s1', config)
    const allow = (mode: string) => {
      withMode(mode)
      return settings(t).autoAllow
    }
    expect([allow('review'), allow('ask'), allow('auto'), allow('bypass')]).toEqual([
      false,
      false,
      true,
      true,
    ])
  })
  it('offers the campaign tools to a session that may coordinate', () => {
    const withModel = { ...config, model: { provider: 'acp', id: 'opencode' } }
    useCoworkSessions.setState({ sessions: [{ id: 's1', mode: 'ask', folder: '/work/api' }] } as never)
    const offered = settings(new CoworkChatTransport('s1', withModel))
    expect(offered.hostTools?.map((t) => t.name)).toContain('campaign_plan')
    expect(typeof offered.onHostTool).toBe('function')

    // A campaign task, or a session with no folder, gets none.
    useCoworkSessions.setState({
      sessions: [{ id: 's1', mode: 'ask', folder: '/work/api', campaign: { id: 'c', role: 'task' } }],
    } as never)
    expect(settings(new CoworkChatTransport('s1', withModel)).hostTools).toBeUndefined()
    useCoworkSessions.setState({ sessions: [{ id: 's1', mode: 'ask', folder: null }] } as never)
    expect(settings(new CoworkChatTransport('s1', withModel)).hostTools).toBeUndefined()
  })
})
