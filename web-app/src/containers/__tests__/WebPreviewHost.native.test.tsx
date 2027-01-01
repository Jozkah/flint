import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react'
import { useWebPreview } from '@/hooks/useWebPreview'
import { useBrowserAgentPane } from '@/hooks/useBrowserAgentPane'

const { invoke, listeners, openUrl, here } = vi.hoisted(() => ({
  here: { main: true },
  invoke: vi.fn(),
  listeners: new Map<string, Set<(e: { payload: unknown }) => void>>(),
  openUrl: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name)!.add(cb)
    return () => listeners.get(name)!.delete(cb)
  }),
}))
vi.mock('@/lib/mainWindow', () => ({ isMainWindow: () => here.main }))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({
    opener: () => ({ openUrl }),
    window: () => ({ createWebviewWindow: vi.fn() }),
  }),
}))

import { WebPreviewHost } from '../WebPreviewHost'

/** To every tab, as the backend announces it: each picks out its own. */
const emit = (payload: unknown) =>
  act(() => listeners.get('web-preview://navigated')?.forEach((cb) => cb({ payload })))
const calls = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd)
const open = (url: string) => act(() => useWebPreview.getState().openUrl(url))
const front = () => useWebPreview.getState().activeId!
const tab = (id = front()) => useWebPreview.getState().tabs.find((t) => t.id === id)!
/** As many views are up as there are tabs with a page. */
const views = (n = 1) =>
  waitFor(() => expect(listeners.get('web-preview://navigated')?.size ?? 0).toBe(n))

describe('WebPreviewHost (native child webview)', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'IS_TAURI', { value: true, writable: true, configurable: true })
    invoke.mockReset().mockResolvedValue(undefined)
    listeners.clear()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 10, top: 20, width: 300, height: 400, right: 310, bottom: 420, x: 10, y: 20,
      toJSON: () => ({}),
    } as DOMRect)
    useWebPreview.getState().close()
    useBrowserAgentPane.setState({ active: false, paused: false, waiting: false, host: null })
  })
  afterEach(() => {
    here.main = true
    vi.restoreAllMocks()
    Object.defineProperty(globalThis, 'IS_TAURI', { value: false, writable: true, configurable: true })
  })

  it('creates a native view instead of an iframe and hides the blocked banner', async () => {
    open('https://github.com/')
    render(<WebPreviewHost />)
    await waitFor(() => expect(calls('web_preview_create')).toHaveLength(1))
    expect(calls('web_preview_create')[0][1]).toMatchObject({
      id: front(),
      url: 'https://github.com/',
    })
    expect(screen.queryByTitle('https://github.com/')).toBeNull()
    expect(screen.getByTestId('wp-native-viewport')).toBeInTheDocument()
  })

  it('falls back to the iframe with the banner when creation fails', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'web_preview_create') throw new Error('no multiwebview')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    open('https://a.com/')
    render(<WebPreviewHost />)
    await waitFor(() => expect(screen.getByTitle('https://a.com/')).toBeInTheDocument())
    expect(screen.queryByTestId('wp-native-viewport')).toBeNull()
    warn.mockRestore()
  })

  it('page loads in the native view update the address bar history', async () => {
    open('https://github.com/')
    render(<WebPreviewHost />)
    await views()
    const id = front()
    // Own initial load finishes.
    emit({ id, url: 'https://github.com/', loading: false })
    // User clicks a link inside the page.
    emit({ id, url: 'https://github.com/jozkah', loading: true })
    expect(tab().history).toEqual(['https://github.com/', 'https://github.com/jozkah'])
    expect(tab().loading).toBe(true)
    // Redirect lands on the final URL: replaces rather than pushes.
    emit({ id, url: 'https://github.com/Jozkah', loading: false })
    expect(tab().history).toEqual(['https://github.com/', 'https://github.com/Jozkah'])
    expect(tab().loading).toBe(false)
    emit({ id, title: 'Jozkah on GitHub' })
    expect(screen.getByRole('tab')).toHaveTextContent('Jozkah on GitHub')
    // Loaded again it says its name only if that changed.
    emit({ id, url: 'https://github.com/Jozkah', loading: true })
    emit({ id, url: 'https://github.com/Jozkah', loading: false })
    expect(screen.getByRole('tab')).toHaveTextContent('Jozkah on GitHub')
    // Events from the native view never echo back as a navigate command.
    expect(calls('web_preview_navigate')).toHaveLength(0)
    // Ignores other ids.
    emit({ id: 'other', url: 'https://evil.test/', loading: true })
    expect(useWebPreview.getState().url()).toBe('https://github.com/Jozkah')
  })

  it('hears a page that is quicker than the news that its view is there', async () => {
    let there = () => {}
    invoke.mockImplementation((cmd: string) =>
      cmd === 'web_preview_create' ? new Promise<void>((r) => (there = r)) : Promise.resolve()
    )
    open('https://example.com/')
    render(<WebPreviewHost />)
    await waitFor(() => expect(calls('web_preview_create')).toHaveLength(1))
    const id = front()
    emit({ id, url: 'https://example.com/', loading: true })
    expect(tab().loading).toBe(true)
    emit({ id, title: 'Example Domain' })
    emit({ id, url: 'https://example.com/', loading: false })
    await act(async () => there())
    expect(screen.getByRole('tab')).toHaveTextContent('Example Domain')
    expect(tab()).toMatchObject({ loading: false, history: ['https://example.com/'] })
  })

  describe('while a view is being made', () => {
    /** Each view is there once `up` has been called for its tab. */
    const slowly = () => {
      const up = new Map<string, () => void>()
      invoke.mockImplementation((cmd: string, args: { id: string }) =>
        cmd === 'web_preview_create'
          ? new Promise<void>((r) => up.set(args.id, r))
          : Promise.resolve()
      )
      return (id: string) => act(async () => up.get(id)!())
    }

    it('another tab can come in front: neither is lost, and none lies over the app', async () => {
      const up = slowly()
      open('https://a.com/')
      const first = front()
      render(<WebPreviewHost />)
      await waitFor(() => expect(calls('web_preview_create')).toHaveLength(1))
      act(() => void useWebPreview.getState().openTab('https://b.com/'))
      const second = front()
      await waitFor(() => expect(calls('web_preview_create')).toHaveLength(2))
      await up(first)
      await waitFor(() => expect(calls('web_preview_hide').at(-1)?.[1]).toEqual({ id: first }))
      // Back to it before the other one is there.
      act(() => useWebPreview.getState().selectTab(first))
      await up(second)
      await waitFor(() => expect(calls('web_preview_hide').at(-1)?.[1]).toEqual({ id: second }))
      expect(calls('web_preview_show').at(-1)?.[1]).toEqual({ id: first })
      expect(calls('web_preview_create')).toHaveLength(2)
      expect(document.querySelector('iframe')).toBeNull()
    })

    it('the tab can be sent somewhere else, and that is where it ends up', async () => {
      const up = slowly()
      act(() => useWebPreview.getState().openForFlint('https://a.com/', 'a1'))
      render(<WebPreviewHost />)
      await waitFor(() => expect(calls('web_preview_create')).toHaveLength(1))
      act(() => useWebPreview.getState().openForFlint('https://b.com/', 'a1'))
      // The page asked for first begins to load all the same.
      emit({ id: 'a1', url: 'https://a.com/', loading: true })
      expect(tab('a1').history).toEqual(['https://a.com/', 'https://b.com/'])
      await up('a1')
      await waitFor(() =>
        expect(calls('web_preview_navigate').at(-1)?.[1]).toEqual({ id: 'a1', url: 'https://b.com/' })
      )
      expect(useWebPreview.getState().url()).toBe('https://b.com/')
    })
  })

  it('toolbar back and reload drive the native view', async () => {
    open('https://a.com/')
    open('https://b.com/')
    render(<WebPreviewHost />)
    await views()
    fireEvent.click(screen.getByTestId('browser-back'))
    await waitFor(() =>
      expect(calls('web_preview_navigate').at(-1)?.[1]).toEqual({ id: front(), url: 'https://a.com/' })
    )
    fireEvent.click(screen.getByTestId('browser-reload'))
    await waitFor(() => expect(calls('web_preview_reload')).toHaveLength(1))
  })

  it('gives every tab a view of its own, which stays while another one is in front', async () => {
    open('https://a.com/')
    const first = front()
    render(<WebPreviewHost />)
    await views()
    act(() => void useWebPreview.getState().openTab('https://b.com/'))
    const second = front()
    await views(2)
    expect(calls('web_preview_create').map(([, a]) => (a as { id: string }).id)).toEqual([first, second])
    // The first is hidden, not closed: what was typed into it is still there.
    await waitFor(() => expect(calls('web_preview_hide').at(-1)?.[1]).toEqual({ id: first }))
    expect(calls('web_preview_close')).toHaveLength(0)
    // What the one behind does stays with it.
    emit({ id: first, url: 'https://a.com/next', loading: true })
    expect(tab(first).history).toHaveLength(1)
    expect(useWebPreview.getState().url()).toBe('https://b.com/')
    act(() => useWebPreview.getState().selectTab(first))
    await waitFor(() => expect(calls('web_preview_show').at(-1)?.[1]).toEqual({ id: first }))
    await waitFor(() => expect(calls('web_preview_hide').at(-1)?.[1]).toEqual({ id: second }))
    act(() => useWebPreview.getState().closeTab(second))
    await waitFor(() => expect(calls('web_preview_close').map(([, a]) => a)).toEqual([{ id: second }]))
  })

  // Every chat window mounts the pane, one waits hidden for the next "New
  // window", and an event for the main window reaches the listeners of all.
  it('is the main window’s alone: another one makes no view and hears none of its events', async () => {
    here.main = false
    open('https://a.com/')
    render(<WebPreviewHost />)
    expect(screen.getByTitle('https://a.com/')).toBeInTheDocument()
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    expect(invoke).not.toHaveBeenCalled()
    expect([...listeners.keys()]).toEqual([])
  })

  it('has no view for a tab on the start page', async () => {
    open('https://a.com/')
    render(<WebPreviewHost />)
    await views()
    act(() => void useWebPreview.getState().openTab())
    expect(screen.getByTestId('browser-start-page')).toBeInTheDocument()
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))))
    expect(calls('web_preview_create')).toHaveLength(1)
  })

  it('knows whose page it is that the native view went on to', async () => {
    act(() => useWebPreview.getState().openForFlint('https://a.com/', 'a1'))
    render(<WebPreviewHost />)
    await views()
    emit({ id: 'a1', url: 'https://a.com/', loading: false })
    act(() => useBrowserAgentPane.getState().apply({ active: true }))
    emit({ id: 'a1', url: 'https://a.com/two', loading: true })
    emit({ id: 'a1', url: 'https://a.com/two', loading: false })
    expect(tab('a1').byFlint).toBe(true)
    // The user took over and followed a link: that page is theirs.
    act(() => useBrowserAgentPane.getState().apply({ active: false, paused: true }))
    emit({ id: 'a1', url: 'https://a.com/three', loading: true })
    expect(tab('a1').byFlint).toBe(false)
  })

  it('keeps the page when the window moves to another place', async () => {
    open('https://a.com/')
    render(<WebPreviewHost />)
    await views()
    const box = screen.getByTestId('wp-native-viewport')
    fireEvent.click(screen.getByTestId('wp-surface-toggle'))
    expect(screen.getByTestId('wp-window')).toHaveAttribute('data-place', 'pip')
    fireEvent.click(screen.getByTestId('browser-enlarge'))
    expect(screen.getByTestId('wp-window')).toHaveAttribute('data-place', 'large')
    fireEvent.click(screen.getByTestId('browser-enlarge'))
    fireEvent.click(screen.getByTestId('wp-surface-toggle'))
    expect(screen.getByTestId('wp-window')).toHaveAttribute('data-place', 'side')
    expect(screen.getByTestId('wp-native-viewport')).toBe(box)
    expect(calls('web_preview_create')).toHaveLength(1)
    expect(calls('web_preview_close')).toHaveLength(0)
    // Large, the window is a dialog itself; the page in it is still to be seen.
    expect(calls('web_preview_hide')).toHaveLength(0)
  })

  it('hides the native view while a dialog is open and closes it on close', async () => {
    open('https://a.com/')
    const { unmount } = render(<WebPreviewHost />)
    await views()
    await waitFor(() => expect(calls('web_preview_create')).toHaveLength(1))
    expect(calls('web_preview_hide')).toHaveLength(0)
    const dlg = document.createElement('div')
    dlg.setAttribute('role', 'dialog')
    dlg.setAttribute('data-state', 'open')
    await act(async () => {
      document.body.appendChild(dlg)
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(calls('web_preview_hide').length).toBeGreaterThan(0)
    dlg.remove()
    act(() => useWebPreview.getState().close())
    await waitFor(() => expect(calls('web_preview_close')).toHaveLength(1))
    unmount()
  })
})
