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

  // A folder with one file may be anything. What it is shows with the next ones.
  it('asks again when more was written, and keeps the answer until then', async () => {
    invoke.mockResolvedValueOnce({ server: 'D:\\kit' })
    const { result, rerender } = renderHook(
      ({ changed }) => useSandboxCopies('one', '/s', FOLDERS, changed),
      { initialProps: { changed: files('server/package.json') } }
    )
    await waitFor(() => expect(result.current).toEqual({ server: 'D:\\kit' }))
    let answer = (_: object) => {}
    invoke.mockReturnValueOnce(new Promise((done) => (answer = done)))
    rerender({ changed: files('server/package.json', 'server/index.js') })
    expect(result.current).toEqual({ server: 'D:\\kit' })
    await act(async () => answer({}))
    expect(result.current).toEqual({})
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('asks once for each change and forgets it with the session', async () => {
    invoke.mockResolvedValue({ 'kit-fix': 'D:\\kit' })
    const { result, rerender } = renderHook(
      ({ session, changed }: { session?: string; changed: { path: string }[] }) =>
        useSandboxCopies(session, '/s', FOLDERS, changed),
      { initialProps: { session: 'one' as string | undefined, changed: files('top.js') } }
    )
    expect(invoke).not.toHaveBeenCalled()
    rerender({ session: 'one', changed: files('kit-fix/a.js') })
    await waitFor(() => expect(result.current).toEqual({ 'kit-fix': 'D:\\kit' }))
    rerender({ session: 'one', changed: files('kit-fix/a.js') })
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
