import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ invoke: vi.fn(), authorize: vi.fn(async () => ({ ok: true })) }))
vi.mock('@tauri-apps/api/core', async (orig) => ({
  ...(await orig<typeof import('@tauri-apps/api/core')>()),
  invoke: h.invoke,
}))
vi.mock('@/lib/backend', async (orig) => ({
  ...(await orig<typeof import('@/lib/backend')>()),
  invokeCommand: h.invoke,
}))
vi.mock('@/hooks/useServiceHub', () => {
  const hub = { app: () => ({ getJanDataFolder: async () => '/data' }) }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})
vi.mock('@/hooks/useDirectEditGrants', () => ({
  useDirectEditGrants: { getState: () => ({ authorize: h.authorize, revokeSession: vi.fn(async () => true) }) },
}))
vi.mock('@/i18n/react-i18next-compat', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))

import { useAutoSessionWorktree } from '../useAutoSessionWorktree'
import { useCoworkWorktrees } from '../useCoworkWorktrees'
import { useHostedSessions } from '@/lib/coworkHosting'

const record = {
  path: '/wt',
  branch: 'flint/x',
  baseSha: 'a',
  sourceRoot: '/repo',
  identity: { root: '/repo', firstCommit: null },
  uncommittedAtCreation: [],
}
const worktrees = () => useCoworkWorktrees.getState()

/** The page of session `s1`, whose worktree is found once `answer` is called. */
async function page() {
  let answer = () => {}
  const found = new Promise<void>((r) => (answer = r))
  h.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'agent_is_git_repo') return true
    if (cmd !== 'agent_worktree_resume' && cmd !== 'agent_worktree_ensure') return undefined
    await found
    return record
  })
  const binding = { sessionId: 's1' as string | null, folder: '/repo' as string | null }
  const input = {
    sessionId: 's1',
    title: 'x',
    folder: '/repo',
    extraFolders: [],
    access: 'managed-worktree' as const,
    turns: 1,
    capabilityKnown: true,
    managedWorktreeCapable: true,
    busy: false,
    currentBinding: () => binding,
  }
  const view = renderHook(({ now }) => useAutoSessionWorktree(now), {
    initialProps: { now: input as Parameters<typeof useAutoSessionWorktree>[0] },
  })
  await waitFor(() =>
    expect(h.invoke).toHaveBeenCalledWith('agent_worktree_resume', expect.anything())
  )
  /** The page shows another session now. */
  const moveOn = () => {
    binding.sessionId = 's2'
    view.rerender({ now: { ...input, sessionId: 's2', access: 'review-only' } })
  }
  return { answer, moveOn, view }
}

describe('the worktree of a session', () => {
  beforeEach(() => {
    h.invoke.mockReset()
    useCoworkWorktrees.setState({ bySession: {}, errorBySession: {} })
    useHostedSessions.setState({ counts: {}, hidden: {} })
  })

  // The hidden page of a session that was left asked for it as well, while the first
  // `git worktree add` still ran, and got a checkout with half of its files.
  it('is set up once, whoever else asks for it meanwhile', async () => {
    const answers: (() => void)[] = []
    h.invoke.mockImplementation(async () => {
      await new Promise<void>((r) => answers.push(r))
      return record
    })
    const asked = [
      worktrees().ensure('s1', '/repo', '/data'),
      worktrees().ensure('s1', '/repo', '/data'),
      worktrees().resume('s1', '/repo', '/data'),
      worktrees().ensure('s2', '/repo', '/data'),
    ]
    expect(answers).toHaveLength(2)
    for (const answer of answers) answer()
    expect(await Promise.all(asked)).toEqual(asked.map(() => ({ ok: true, record })))
    // And anew afterwards.
    h.invoke.mockReset().mockResolvedValue(record)
    await worktrees().resume('s1', '/repo', '/data')
    expect(h.invoke).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['is forgotten when the page shows another session by then', {}, false],
    ['is kept when another page of the session goes on with it', { s1: 1 }, true],
  ])('%s', async (_what, hidden, kept) => {
    const { answer, moveOn, view } = await page()
    moveOn()
    useHostedSessions.setState({ hidden: hidden as Record<string, number> })
    await act(async () => {
      answer()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(!!worktrees().bySession.s1).toBe(kept)
    view.unmount()
  })

  // On a drive without permissions, for one. It asked for ever, with a message each time.
  it('is asked for once when it may not be written to', async () => {
    h.authorize.mockResolvedValue({ ok: false, reason: 'no permissions on this drive' } as never)
    const { answer, view } = await page()
    let asked = 0
    h.authorize.mockImplementation((async () => {
      if (++asked > 5) await new Promise(() => {})
      return { ok: false, reason: 'no permissions on this drive' }
    }) as never)
    await act(async () => {
      answer()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(asked).toBe(1)
    expect(view.result.current.settingUp).toBe(false)
    view.unmount()
  })
})
