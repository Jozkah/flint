import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.fn()
vi.mock('@/lib/backend', () => ({ invokeCommand: (...a: unknown[]) => invoke(...a) }))

import { useSandboxCopies } from '../useSandboxCopies'

const FOLDERS = ['D:\\kit']
const files = (...paths: string[]) => paths.map((path) => ({ path }))

describe('useSandboxCopies', () => {
  beforeEach(() => {
    invoke.mockReset()
  })

  it('asks once for each new folder and forgets it with the session', async () => {
    invoke.mockResolvedValue({ 'kit-fix': 'D:\\kit' })
    const { result, rerender } = renderHook(
      ({ session, changed }: { session?: string; changed: { path: string }[] }) =>
        useSandboxCopies(session, '/s', FOLDERS, changed),
      { initialProps: { session: 'one' as string | undefined, changed: files('top.js') } }
    )
    expect(invoke).not.toHaveBeenCalled()
    rerender({ session: 'one', changed: files('kit-fix/a.js') })
    await waitFor(() => expect(result.current).toEqual({ 'kit-fix': 'D:\\kit' }))
    rerender({ session: 'one', changed: files('kit-fix/a.js', '/s/kit-fix/b.js') })
    expect(invoke.mock.calls).toEqual([
      ['agent_sandbox_copies', { session: 'one', projects: FOLDERS, names: ['kit-fix'] }],
    ])
    rerender({ session: undefined, changed: files('kit-fix/a.js') })
    expect(result.current).toEqual({})
  })

  it('does without where it cannot be told', async () => {
    invoke.mockRejectedValue(new Error('gone'))
    const { result } = renderHook(() => useSandboxCopies('one', '/s', FOLDERS, files('kit-fix/a.js')))
    await act(async () => {})
    expect(result.current).toEqual({})
  })
})
