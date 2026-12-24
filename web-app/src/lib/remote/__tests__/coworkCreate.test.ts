// A Cowork session started from a phone or browser: what it may write.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { coworkActions } from '../appActionsCowork'

describe('a Cowork session started from the remote', () => {
  beforeEach(() => useCoworkSessions.setState({ sessions: [], currentId: null } as never))

  it('is review only, as the phone says, though a folder attached on the desktop may be edited', () => {
    const id = coworkActions().createCowork({ folder: 'C:/work/acme', mode: 'auto' })
    const session = useCoworkSessions.getState().sessions.find((s) => s.id === id)
    expect(session).toMatchObject({ folder: 'C:/work/acme', mode: 'auto', access: 'review-only' })
  })
})
