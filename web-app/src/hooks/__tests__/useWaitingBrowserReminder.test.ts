import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

const { invoke, here, heard } = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(null),
  here: { main: true },
  heard: { cb: undefined as ((e: { payload: unknown }) => void) | undefined },
}))
vi.mock('@/lib/backend', () => ({ invokeCommand: invoke }))
vi.mock('@/lib/mainWindow', () => ({ isMainWindow: () => here.main }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => {
    heard.cb = cb
    return () => (heard.cb = undefined)
  }),
}))
vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('sonner', () => ({ toast: { info: vi.fn(), dismiss: vi.fn() } }))

import { toast } from 'sonner'
import { useWaitingBrowserReminder } from '../useWaitingBrowserReminder'

beforeEach(() => {
  ;(globalThis as { IS_TAURI?: boolean }).IS_TAURI = true
  vi.clearAllMocks()
})
afterEach(() => {
  here.main = true
  delete (globalThis as { IS_TAURI?: boolean }).IS_TAURI
})

it('says that Flint waits for a browser nobody looks at, and hands it back from there', async () => {
  const { unmount } = renderHook(() => useWaitingBrowserReminder())
  await vi.waitFor(() => expect(heard.cb).toBeDefined())
  act(() => heard.cb!({ payload: { run: 'r1', waiting: true } }))
  const [said, more] = vi.mocked(toast.info).mock.calls[0]
  expect(said).toBe('Flint is waiting')
  expect(more).toMatchObject({ id: 'browser-waiting-r1', description: 'Agent browser', duration: Infinity })
  const { label, onClick } = more!.action as unknown as { label: string; onClick: () => void }
  expect(label).toBe('Hand back')
  onClick()
  expect(invoke).toHaveBeenCalledWith('browser_tool_control', { run: 'r1', user: false })
  act(() => heard.cb!({ payload: { run: 'r1', waiting: false } }))
  expect(toast.dismiss).toHaveBeenCalledWith('browser-waiting-r1')
  unmount()
  expect(heard.cb).toBeUndefined()
})

it('says it in one window only', async () => {
  here.main = false
  renderHook(() => useWaitingBrowserReminder())
  await act(async () => {})
  expect(heard.cb).toBeUndefined()
})
