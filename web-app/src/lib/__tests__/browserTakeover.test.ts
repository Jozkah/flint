import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@/lib/backend', () => ({ invokeCommand: invoke }))

import i18n from '@/i18n/setup'
import {
  actInAgentBrowser,
  controlAgentBrowser,
  refusalText,
  sendAgentBrowserInput,
} from '../browserTakeover'

const t = (key: string, values?: Record<string, unknown>) => i18n.t(key, values) as string

beforeEach(() => invoke.mockReset().mockResolvedValue(null))

describe('driving the agent’s browser by hand', () => {
  it('names the run whose browser it is with everything that is sent', async () => {
    const text = [{ type: 'text' as const, text: 'Ada' }]
    await controlAgentBrowser('r1', true)
    await sendAgentBrowserInput('r1', text)
    await actInAgentBrowser('r1', { type: 'go', url: 'http://localhost:5173/' })
    expect(invoke.mock.calls).toEqual([
      ['browser_tool_control', { run: 'r1', user: true }],
      ['browser_tool_input', { run: 'r1', events: text }],
      ['browser_tool_act', { run: 'r1', action: { type: 'go', url: 'http://localhost:5173/' } }],
    ])
  })

  it('has words for everything that can be refused', () => {
    expect(
      refusalText({ code: 'outside', allowed: ['http://localhost:1', 'http://localhost:2'] }, t)
    ).toBe('This browser only opens pages from http://localhost:1, http://localhost:2.')
    expect(refusalText({ code: 'tooManyTabs', most: 8 }, t)).toBe('At most 8 tabs can be open. Close one first.')
    const said = (['ended', 'notAnAddress', 'unreachable', 'download', 'failed'] as const).map((code) =>
      refusalText({ code }, t)
    )
    expect(new Set(said).size).toBe(5)
    for (const words of said) expect(words).toMatch(/^[A-Z].*\.$/)
  })

  it('says nothing about a click that came a moment too late', () => {
    expect(refusalText({ code: 'notInControl' }, t)).toBe('')
  })

  it('has an answer to an error of any other kind', () => {
    for (const why of ['command browser_tool_act not found', undefined, new Error('x')]) {
      expect(refusalText(why, t)).toBe('The browser did not do that. Try again.')
    }
  })
})
