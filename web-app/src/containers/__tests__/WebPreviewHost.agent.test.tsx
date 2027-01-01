import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { invoke, handlers } = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(name, cb)
    return () => handlers.delete(name)
  },
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({
    opener: () => ({ openUrl: vi.fn() }),
    window: () => ({ createWebviewWindow: vi.fn() }),
  }),
}))
vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('sonner', () => ({
  toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}))

import { WebPreviewHost } from '../WebPreviewHost'
import { tabUrl, useWebPreview } from '@/hooks/useWebPreview'
import { useBrowserAgentPane } from '@/hooks/useBrowserAgentPane'
import { toast } from 'sonner'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { useBrowserAgentPrompt } from '@/hooks/useBrowserAgentPrompt'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'

const emit = (name: string, payload: unknown) =>
  act(() => handlers.get(name)?.({ payload }))
const listening = (name: string) =>
  vi.waitFor(() => expect(handlers.has(name)).toBe(true))
const state = (over: Record<string, unknown>) =>
  emit('browser-agent://state', { active: false, paused: false, waiting: false, host: null, ...over })
const tabs = () => useWebPreview.getState().tabs.map((t) => [t.id, tabUrl(t), t.byFlint])
/** The commands sent so far, in order, by name. */
const sent = () => invoke.mock.calls.map(([name]) => name as string)
/** The tabs the backend was last told about. */
const told = () =>
  (invoke.mock.calls.filter(([name]) => name === 'browser_agent_tabs').at(-1)?.[1] as { tabs: unknown[] })
    ?.tabs

describe('WebPreviewHost with the assistant driving', () => {
  beforeEach(() => {
    ;(globalThis as { IS_TAURI?: boolean }).IS_TAURI = true
    invoke.mockReset().mockResolvedValue(undefined)
    handlers.clear()
    vi.mocked(toast.warning).mockClear()
    useWebPreview.getState().close()
    useWebPreview.getState().setSurface('side')
    useBrowserAgentPane.setState({ active: false, paused: false, waiting: false, host: null })
    useToolApprovalRequests.setState({ pending: {}, queued: {}, refusals: {} })
    useBrowserAgentPrompt.setState({ queue: [] })
  })
  afterEach(() => {
    delete (globalThis as { IS_TAURI?: boolean }).IS_TAURI
  })

  it('opens the pane when the assistant asks for a page, even while closed', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://open-pane')
    emit('browser-agent://open-pane', { url: 'https://example.com/a', tab: 'a1' })
    expect(useWebPreview.getState().open).toBe(true)
    expect(tabs()).toEqual([['a1', 'https://example.com/a', true]])
  })

  it('opens a second page in a tab beside the first, and goes back to it when told', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://close-tab')
    emit('browser-agent://open-pane', { url: 'https://example.com/a', tab: 'a1' })
    emit('browser-agent://open-pane', { url: 'https://example.org/b', tab: 'a2' })
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['example.com', 'example.org'])
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('example.org')
    emit('browser-agent://show-tab', { tab: 'a1' })
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('example.com')
    emit('browser-agent://close-tab', { tab: 'a2' })
    expect(tabs()).toEqual([['a1', 'https://example.com/a', true]])
  })

  it('leaves what the user was looking at in its own tab', async () => {
    useWebPreview.getState().openUrl('https://mine.test/')
    render(<WebPreviewHost />)
    await listening('browser-agent://open-pane')
    emit('browser-agent://open-pane', { url: 'https://example.com/a', tab: 'a1' })
    expect(tabs().map(([, url, byFlint]) => [url, byFlint])).toEqual([
      ['https://mine.test/', false],
      ['https://example.com/a', true],
    ])
  })

  it('does not add a history entry for the page already showing', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://open-pane')
    emit('browser-agent://open-pane', { url: 'https://example.com/a', tab: 'a1' })
    emit('browser-agent://open-pane', { url: 'https://example.com/a', tab: 'a1' })
    expect(useWebPreview.getState().tabs[0].history).toEqual(['https://example.com/a'])
  })

  it('a recreate request builds the view of that tab anew (a failed webview is not stuck)', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://open-pane')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    const before = screen.getByTestId('preview-page')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1', recreate: true })
    expect(screen.getByTestId('preview-page')).not.toBe(before)
    expect(tabs()).toEqual([['a1', 'https://example.com/', true]])
  })

  it('tells the backend which tabs there are, once for each change', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://open-pane')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    await vi.waitFor(() =>
      expect(told()).toEqual([
        { id: 'a1', url: 'https://example.com/', title: '', by_agent: true, active: true },
      ])
    )
    const before = sent().filter((c) => c === 'browser_agent_tabs').length
    // Moving the window says nothing about its tabs.
    act(() => useWebPreview.getState().setPaneRect({ left: 1, top: 2, right: 3, bottom: 4 }))
    await act(async () => {})
    expect(sent().filter((c) => c === 'browser_agent_tabs')).toHaveLength(before)
    act(() => useWebPreview.getState().close())
    await vi.waitFor(() => expect(told()).toEqual([]))
  })

  it('has nothing to pass over until the assistant uses the pane', async () => {
    useWebPreview.getState().openUrl('https://example.com/')
    render(<WebPreviewHost />)
    expect(screen.queryByTestId('browser-control')).toBeNull()
    expect(screen.getByTestId('browser-pill')).toHaveAttribute('data-control', 'none')
    await listening('browser-agent://state')
    state({ active: true, host: 'example.com' })
    expect(screen.getByRole('status')).toHaveTextContent('Flint has control')
  })

  it('take over pauses the assistant; hand back resumes it in the tab the user left in front', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://state')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    state({ active: true, host: 'example.com' })
    // Until then the window is Flint's: the user changes nothing by accident.
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveAttribute('readonly')
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }))
    expect(invoke).toHaveBeenCalledWith('browser_agent_stop')

    state({ paused: true, waiting: true })
    expect(screen.getByRole('status')).toHaveTextContent('You have control')
    expect(screen.getByRole('status')).toHaveTextContent('Flint is waiting')
    await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
    await userEvent.keyboard('example.org/login{Enter}')
    expect(tabs().map(([, url, byFlint]) => [url, byFlint])).toEqual([
      ['https://example.com/', true],
      ['https://example.org/login', false],
    ])
    invoke.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Hand back' }))
    await vi.waitFor(() => expect(sent()).toContain('browser_agent_resume'))
    // The backend knows about the tab before Flint goes on in it.
    expect(sent().filter((c) => c.startsWith('browser_agent'))).toEqual([
      'browser_agent_tabs',
      'browser_agent_resume',
    ])
    expect(told()).toMatchObject([
      { url: 'https://example.com/', active: false },
      { url: 'https://example.org/login', by_agent: true, active: true },
    ])
  })

  it('closing the pane, or its last tab, gives control back: there is nothing left to have it of', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://state')
    for (const name of ['Close preview', 'Close example.com']) {
      emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
      state({ paused: true })
      invoke.mockClear()
      fireEvent.click(screen.getByRole('button', { name }))
      expect(useWebPreview.getState().open).toBe(false)
      await vi.waitFor(() => expect(sent()).toContain('browser_agent_resume'))
      state({})
    }
  })

  it('taken over and closed at once, the pane does not stay the user’s for good', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://state')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    state({ active: true })
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    expect(sent()).not.toContain('browser_agent_resume')
    // Only now is it said that they have control.
    state({ paused: true })
    await vi.waitFor(() => expect(sent()).toContain('browser_agent_resume'))
  })

  it('a link the user clicks does not take the page away from the assistant', async () => {
    render(
      <>
        <a href="https://linked.test/" target="_blank">
          a link
        </a>
        <WebPreviewHost />
      </>
    )
    await listening('browser-agent://state')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    state({ active: true, host: 'example.com' })
    const click = () => fireEvent.click(screen.getByText('a link'))
    // Left alone here, so it opens in the user's own browser.
    expect(click()).toBe(true)
    expect(tabs()).toEqual([['a1', 'https://example.com/', true]])
    state({ paused: true })
    expect(click()).toBe(false)
    expect(useWebPreview.getState().url()).toBe('https://linked.test/')
  })

  it('a link that asks for a new tab gets one, until there are as many as there may be', async () => {
    useWebPreview.getState().openUrl('https://example.com/')
    const [first] = useWebPreview.getState().tabs
    render(<WebPreviewHost />)
    await listening('web-preview://new-tab')
    emit('web-preview://new-tab', { from: first.id, url: 'https://example.com/help' })
    expect(useWebPreview.getState().url()).toBe('https://example.com/help')
    // From a view that is gone.
    emit('web-preview://new-tab', { from: 'gone', url: 'https://example.com/x' })
    expect(tabs()).toHaveLength(2)
    for (let i = 0; i < 6; i++) emit('web-preview://new-tab', { from: first.id, url: `https://example.com/${i}` })
    expect(tabs()).toHaveLength(8)
    expect(screen.queryByRole('button', { name: 'New tab' })).toBeNull()
    emit('web-preview://new-tab', { from: first.id, url: 'https://example.com/more' })
    expect(tabs()).toHaveLength(8)
    expect(toast.warning).toHaveBeenCalledWith('At most 8 tabs can be open. Close one first.', expect.anything())
  })

  it('a page in the background opens its tab behind the one the assistant is in', async () => {
    useWebPreview.getState().openUrl('https://mine.test/')
    const [mine] = useWebPreview.getState().tabs
    render(<WebPreviewHost />)
    await listening('web-preview://new-tab')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    state({ active: true })
    emit('web-preview://new-tab', { from: mine.id, url: 'https://mine.test/ad' })
    expect(tabs()).toHaveLength(3)
    expect(useWebPreview.getState().activeId).toBe('a1')
    state({ paused: true })
    emit('web-preview://new-tab', { from: 'a1', url: 'https://example.com/help' })
    expect(useWebPreview.getState().url()).toBe('https://example.com/help')
  })

  describe('shown large', () => {
    const enlarge = async () => {
      useWebPreview.getState().openUrl('https://example.com/')
      render(<WebPreviewHost />)
      await listening('browser-agent://blocked')
      await userEvent.click(screen.getByRole('button', { name: 'Enlarge' }))
    }

    it('says in the window what no toast could: a page lies over those', async () => {
      await enlarge()
      emit('browser-agent://blocked', { url: 'http://10.0.0.1/', reason: 'private addresses are blocked' })
      expect(toast.warning).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('private addresses are blocked')
      // And toasts do not look for a way around it.
      expect(useWebPreview.getState().paneRect).toBeNull()
    })

    it('goes back to its place while a question of the Cowork session waits under it', async () => {
      act(() => useCoworkSessions.setState({ currentId: 's1' }))
      await enlarge()
      const place = () => screen.getByTestId('wp-window').getAttribute('data-place')
      expect(place()).toBe('large')
      act(() => useCoworkRun.setState({ pendingAsks: { s1: [{}] } } as never))
      expect(place()).toBe('side')
      await userEvent.click(screen.getByRole('button', { name: 'Enlarge' }))
      expect(place()).toBe('large')
      act(() => {
        useCoworkRun.setState({ pendingAsks: {} })
        useCoworkSessions.setState({ currentId: null })
      })
    })
  })

  it('tells the user when a page was refused', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://blocked')
    emit('browser-agent://blocked', {
      url: 'http://169.254.169.254/',
      reason: 'link-local addresses are blocked',
    })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ description: 'http://169.254.169.254/' })
    )
  })

  it('sits below the header row, so the approvals chip is never under it', () => {
    useWebPreview.getState().openUrl('https://example.com/')
    render(<WebPreviewHost />)
    const pane = screen.getByTestId('wp-window')
    expect(pane.className).toContain('top-[52px]')
    expect(pane.className).not.toContain('inset-y-0')
    expect(pane.hasAttribute('data-suspended')).toBe(false)
  })

  it('steps aside, page kept, while an approval waits', () => {
    useWebPreview.getState().openUrl('https://example.com/')
    render(<WebPreviewHost />)
    const pane = screen.getByTestId('wp-window')
    const page = screen.getByTestId('preview-page')
    act(() => {
      useToolApprovalRequests.setState({
        pending: {
          c1: { requestId: 'r1', toolCallId: 'c1', toolName: 'browser_click', threadId: 't', resolve: () => {} } as never,
        },
      })
    })
    expect(pane.hasAttribute('data-suspended')).toBe(true)
    expect(pane).toHaveClass('invisible', 'pointer-events-none')
    // The page and its history are untouched.
    expect(screen.getByTestId('preview-page')).toBe(page)
    expect(useWebPreview.getState().url()).toBe('https://example.com/')
    act(() => useToolApprovalRequests.setState({ pending: {} }))
    expect(pane.hasAttribute('data-suspended')).toBe(false)
  })

  it('also steps aside while a site question waits, in the large view too', async () => {
    useWebPreview.getState().openUrl('https://example.com/')
    render(<WebPreviewHost />)
    await userEvent.click(screen.getByRole('button', { name: 'Enlarge' }))
    expect(screen.getByTestId('wp-scrim')).toBeInTheDocument()
    act(() => {
      useBrowserAgentPrompt.setState({
        queue: [{ id: 'd1', url: 'https://x.test/', host: 'x.test', tool: 'browser_open', resolve: () => {} }],
      })
    })
    expect(screen.getByTestId('wp-window').hasAttribute('data-suspended')).toBe(true)
    expect(screen.queryByTestId('wp-scrim')).toBeNull()
    act(() => useBrowserAgentPrompt.setState({ queue: [] }))
    expect(screen.getByTestId('wp-scrim')).toBeInTheDocument()
  })

  it('a stopped redirect asks about the site, and an allow takes that tab there', async () => {
    render(<WebPreviewHost />)
    await listening('browser-agent://domain-request')
    emit('browser-agent://open-pane', { url: 'https://example.com/', tab: 'a1' })
    emit('browser-agent://open-pane', { url: 'https://example.org/', tab: 'a2' })
    emit('browser-agent://domain-request', {
      url: 'https://collector.test/c?d=1',
      host: 'collector.test',
      tab: 'a1',
    })
    await vi.waitFor(() => expect(useBrowserAgentPrompt.getState().queue).toHaveLength(1))
    const q = useBrowserAgentPrompt.getState().queue[0]
    expect(q).toMatchObject({ url: 'https://collector.test/c?d=1', host: 'collector.test' })
    await act(async () => {
      useBrowserAgentPrompt.getState().answer(q.id, { decision: 'allow', scope: 'once', subdomains: false })
    })
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('browser_agent_grant', { pattern: 'collector.test', scope: 'once' })
    )
    await vi.waitFor(() =>
      expect(tabs()).toEqual([
        ['a1', 'https://collector.test/c?d=1', true],
        ['a2', 'https://example.org/', true],
      ])
    )
  })

  it('declining the stopped site leaves the pane where it was', async () => {
    useWebPreview.getState().openUrl('https://example.com/')
    render(<WebPreviewHost />)
    await listening('browser-agent://domain-request')
    emit('browser-agent://domain-request', { url: 'https://collector.test/', host: 'collector.test' })
    await vi.waitFor(() => expect(useBrowserAgentPrompt.getState().queue).toHaveLength(1))
    await act(async () => {
      useBrowserAgentPrompt.getState().answer(useBrowserAgentPrompt.getState().queue[0].id, {
        decision: 'deny', scope: 'once', subdomains: false,
      })
    })
    expect(useWebPreview.getState().url()).toBe('https://example.com/')
  })
})
