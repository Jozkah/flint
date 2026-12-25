import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { activeTab } from '@/lib/coworkCode'
import { useCoworkPathActions, type CoworkPathActionsArgs } from '../useCoworkPathActions'

const open = (over: Record<string, unknown>) => {
  const session = { id: 's1', title: 'T', folder: '/work/app', turns: [], messages: [], updated: 1, ...over }
  useCoworkSessions.setState({ sessions: [session], currentId: 's1' } as never)
  const { result } = renderHook(() =>
    useCoworkPathActions({
      paneSessionIdRef: { current: 's1' },
      setRail: vi.fn(),
      effective: { access: 'sandbox', destination: 'sandbox', readRoot: null },
      folder: '/work/app',
      liveGrant: undefined,
      treeRoot: '/work/app',
      workspacePath: null,
      extraFolders: [],
      session,
      t: (k: string) => k,
      serviceHub: {},
      rail: null,
    } as unknown as CoworkPathActionsArgs)
  )
  result.current.openToolPath('src/new.py')
  return activeTab(useCoworkSessions.getState().sessions[0].codePanel!)
}

describe('useCoworkPathActions', () => {
  beforeEach(() => useCoworkSessions.setState({ sessions: [], currentId: undefined } as never))

  it("opens a server session's file from the tree the session works in", () => {
    expect(open({ remote: true })).toMatchObject({ path: 'src/new.py', origin: { kind: 'project' } })
  })

  it("opens a local review-only session's file from its sandbox", () => {
    expect(open({})).toMatchObject({ path: 'src/new.py', origin: { kind: 'sandbox' } })
  })
})
