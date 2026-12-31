import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@/lib/backend', async (original) => ({
  ...(await original<object>()),
  invokeCommand: invoke,
}))
vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('sonner', () => ({ toast: { info: vi.fn() } }))

import { toast } from 'sonner'
import { AgentBrowserWindow } from '../AgentBrowserWindow'
import { CoworkRailToolbar } from '../CoworkRailToolbar'
import { useBrowserToolMirror } from '@/hooks/useBrowserToolMirror'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'

const shot = 'data:image/jpeg;base64,AAAA'
const frame2 = 'data:image/jpeg;base64,BBBB'

const notice = (over: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  runId: 'r1',
  kind: 'action',
  action: 'click e12 button "Save"',
  url: 'http://127.0.0.1:5173/form',
  title: 'Form',
  screenshot: shot,
  ...over,
})
const TWO = [
  { id: 't1', title: 'Shop', active: false },
  { id: 't2', title: 'Upload page', active: true },
]
const apply = (n: unknown, now?: number) => act(() => useBrowserToolMirror.getState().apply(n, now))
/** What the backend says about the window around the page. */
const state = (over: Record<string, unknown> = {}) =>
  apply({
    sessionId: 's1',
    runId: 'r1',
    kind: 'state',
    state: {
      control: 'flint',
      waiting: false,
      tabs: TWO,
      address: 'http://127.0.0.1:5173/upload?step=2',
      canBack: true,
      canForward: false,
      loading: false,
      prompt: null,
      refused: null,
      ...over,
    },
  })
const did = () =>
  invoke.mock.calls
    .filter(([command]) => command === 'browser_tool_act')
    .map(([, args]) => args as { run: string; action: unknown })
const button = (name: string) => screen.getByRole('button', { name })

describe('AgentBrowserWindow', () => {
  let attach: ReturnType<typeof vi.fn>
  let watch: ReturnType<typeof vi.fn>
  let release: ReturnType<typeof vi.fn>
  beforeEach(() => {
    release = vi.fn()
    attach = vi.fn().mockResolvedValue(() => undefined)
    watch = vi.fn().mockReturnValue(release)
    invoke.mockReset().mockResolvedValue(null)
    useBrowserToolMirror.setState({ byId: {}, attach, watch } as never)
    useToolApprovalRequests.setState({ pending: {}, queued: {}, refusals: {} })
  })

  it('renders nothing until the agent has used its browser, and asks for nothing', () => {
    const { container } = render(<AgentBrowserWindow sessionId="s1" />)
    expect(container).toBeEmptyDOMElement()
    expect(attach).toHaveBeenCalled()
    expect(watch).not.toHaveBeenCalled()
  })

  it('is a browser window with the tabs, the address, the page and what Flint did last', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state()
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Shop', 'Upload page'])
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Upload page')
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('http://127.0.0.1:5173/upload?step=2')
    expect(screen.getByTestId('browser-status')).toHaveTextContent('Last action: click e12 button "Save"')
    expect(screen.getByTestId('agent-page')).toHaveAttribute('src', shot)
    expect(screen.getByTestId('browser-live')).toHaveAttribute('data-live', 'true')
    // Only ever a picture of the page: no frame or webview, and while Flint has
    // control nothing that would take what the user does on it.
    expect(document.querySelector('iframe, webview, object, embed')).toBeNull()
    expect(screen.queryByTestId('agent-page-hands')).toBeNull()
  })

  it('has one tab from the first notice on, before the window was described', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Form'])
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('http://127.0.0.1:5173/form')
    expect(screen.getByRole('group', { name: 'Who has control' })).toHaveTextContent('Flint has control')
  })

  it('asks the backend for the live view only while it shows the browser', () => {
    const { unmount } = render(<AgentBrowserWindow sessionId="s1" />)
    expect(watch).not.toHaveBeenCalled()
    apply(notice())
    expect(watch.mock.calls).toEqual([['s1']])
    unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('updates the picture as frames arrive without touching the rest', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    apply(notice({ kind: 'frame', action: '', url: '', title: '', screenshot: frame2 }))
    expect(screen.getByTestId('agent-page')).toHaveAttribute('src', frame2)
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveValue('http://127.0.0.1:5173/form')
    expect(screen.getByTestId('browser-status')).toHaveTextContent('click e12')
  })

  it('passes control over and back, to the run whose browser it is', async () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state()
    await userEvent.click(button('Take over'))
    expect(invoke).toHaveBeenCalledWith('browser_tool_control', { run: 'r1', user: true })
    // Nothing is pretended: the window says so once the backend has.
    expect(screen.queryByTestId('agent-page-hands')).toBeNull()
    state({ control: 'user', waiting: true })
    expect(screen.getByRole('status')).toHaveTextContent('You have control')
    expect(screen.getByRole('status')).toHaveTextContent('Flint is waiting')
    expect(screen.getByTestId('agent-page-hands')).toBeInTheDocument()
    await userEvent.click(button('Hand back'))
    expect(invoke).toHaveBeenLastCalledWith('browser_tool_control', { run: 'r1', user: false })
  })

  it('does what the user asks of the window once they have control', async () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state({ control: 'user' })
    await userEvent.click(screen.getByRole('tab', { name: 'Shop' }))
    await userEvent.click(button('Close Shop'))
    await userEvent.click(button('New tab'))
    await userEvent.click(button('Back'))
    await userEvent.click(button('Reload'))
    const address = screen.getByRole('textbox', { name: 'Address' })
    await userEvent.click(address)
    await userEvent.keyboard('127.0.0.1:5173/other{Enter}')
    expect(did()).toEqual(
      [
        { type: 'switchTab', id: 't1' },
        { type: 'closeTab', id: 't1' },
        { type: 'newTab' },
        { type: 'back' },
        { type: 'reload' },
        { type: 'go', url: 'http://127.0.0.1:5173/other' },
      ].map((action) => ({ run: 'r1', action }))
    )
    expect(button('Forward')).toBeDisabled()
  })

  it('says why an address was refused, and which ones this browser opens', async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === 'browser_tool_act') {
        throw { code: 'outside', allowed: ['http://127.0.0.1:5173', 'http://127.0.0.1:5174'] }
      }
    })
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state({ control: 'user' })
    await userEvent.click(screen.getByRole('textbox', { name: 'Address' }))
    await userEvent.keyboard('example.com{Enter}')
    expect(await screen.findByText(/only opens pages from/)).toHaveTextContent(
      'This browser only opens pages from http://127.0.0.1:5173, http://127.0.0.1:5174.'
    )
  })

  it('says what the page tried in vain, each time, and not what was there before', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    state({ control: 'user', refused: { seq: 4, why: { code: 'download' } } })
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    state({ control: 'user', refused: { seq: 5, why: { code: 'download' } } })
    expect(screen.getByRole('alert')).toHaveTextContent('Downloads are off in this browser.')
  })

  it('does not say it again when they take over once more', () => {
    vi.useFakeTimers()
    try {
      render(<AgentBrowserWindow sessionId="s1" />)
      const once = { seq: 5, why: { code: 'download' } }
      state({ control: 'user' })
      state({ control: 'user', refused: once })
      act(() => vi.advanceTimersByTime(10_000))
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
      state({ control: 'flint' })
      state({ control: 'user', refused: once })
      expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    } finally {
      vi.useRealTimers()
    }
  })

  it('goes away when the browser turns out to be gone, and says so', async () => {
    invoke.mockRejectedValue({ code: 'ended' })
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state()
    await userEvent.click(button('Take over'))
    await waitFor(() => expect(screen.queryByTestId('agent-browser-window')).toBeNull())
    expect(toast.info).toHaveBeenCalledWith('This browser is closed.', expect.anything())
  })

  it('has the address ready in a tab opened from the page', async () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state({ control: 'user' })
    fireEvent.keyDown(screen.getByTestId('agent-page-hands'), { key: 't', ctrlKey: true })
    expect(did()).toEqual([{ run: 'r1', action: { type: 'newTab' } }])
    state({ control: 'user', address: '', tabs: [...TWO.map((t) => ({ ...t, active: false })), { id: 't3', title: '', active: true }] })
    expect(screen.getByRole('textbox', { name: 'Address' })).toHaveFocus()
  })

  it('a click that came a moment too late needs no words', async () => {
    invoke.mockRejectedValue({ code: 'notInControl' })
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state({ control: 'user' })
    await userEvent.click(button('Reload'))
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })

  it('shows the start page for a blank tab', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    state({ control: 'user', address: '' })
    expect(screen.getByTestId('browser-start-page')).toBeInTheDocument()
  })

  it('is shown large over the app, and comes back by its button, Escape or a click beside it', async () => {
    render(<AgentBrowserWindow sessionId="s1" onHide={vi.fn()} />)
    apply(notice())
    state()
    const large = () => screen.queryByTestId('agent-browser-large')
    await userEvent.click(button('Enlarge'))
    expect(screen.getByRole('dialog', { name: 'Agent browser' })).toBeInTheDocument()
    // One window, not two.
    expect(screen.getAllByTestId('browser-frame')).toHaveLength(1)
    // The focus went along, to the control of the window.
    await waitFor(() => expect(button('Take over')).toHaveFocus())
    await userEvent.click(button('Back to normal size'))
    expect(large()).toBeNull()
    await userEvent.click(button('Enlarge'))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(large()).toBeNull()
    await userEvent.click(button('Enlarge'))
    fireEvent.click(large()!.querySelector('[aria-hidden]')!)
    expect(large()).toBeNull()
  })

  describe('while a question waits', () => {
    const large = () => screen.queryByTestId('agent-browser-large')
    /** An approval that waits in the conversation `threadId`. */
    const ask = (threadId: string | null) =>
      act(() =>
        useToolApprovalRequests.setState({
          pending: threadId
            ? { c1: { requestId: 'r1', toolCallId: 'c1', toolName: 'browser', threadId, resolve: () => {} } as never }
            : {},
        })
      )

    it('goes back to its place, as the large view would lie over it', async () => {
      render(<AgentBrowserWindow sessionId="s1" />)
      apply(notice())
      await userEvent.click(button('Enlarge'))
      ask('s1')
      expect(large()).toBeNull()
      expect(screen.getByTestId('agent-page')).toBeInTheDocument()
      ask(null)
      expect(large()).toBeInTheDocument()
      // An ask card or a plan is one as well.
      act(() => useCoworkRun.setState({ pendingAsks: { s1: [{}] } } as never))
      expect(large()).toBeNull()
      act(() => useCoworkRun.setState({ pendingAsks: {} }))
    })

    it('is large all the same when the user asks for it, or when it is not about this conversation', async () => {
      render(<AgentBrowserWindow sessionId="s1" />)
      apply(notice())
      ask('s1')
      await userEvent.click(button('Enlarge'))
      expect(large()).toBeInTheDocument()
      // The next question is a new one.
      ask(null)
      ask('s1')
      expect(large()).toBeNull()
      ask('another')
      expect(large()).toBeInTheDocument()
    })
  })

  it('leaves the keyboard to a dialog that is over the large view', async () => {
    // Nothing has a place in jsdom, and what is not on screen is no stop for Tab.
    const rects = vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as never)
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice())
    await userEvent.click(button('Enlarge'))
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.innerHTML = '<button>Allow</button>'
    document.body.append(dialog)
    const inside = dialog.querySelector('button')!
    act(() => inside.focus())
    fireEvent.keyDown(inside, { key: 'Tab' })
    expect(inside).toHaveFocus()
    fireEvent.keyDown(inside, { key: 'Escape' })
    expect(screen.getByTestId('agent-browser-large')).toBeInTheDocument()
    dialog.remove()
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    fireEvent.keyDown(document.body, { key: 'Tab' })
    expect(screen.getByRole('dialog', { name: 'Agent browser' })).toContainElement(document.activeElement as HTMLElement)
    rects.mockRestore()
  })

  it('reads idle once nothing has happened for a while, and live again on a frame', () => {
    vi.useFakeTimers()
    try {
      render(<AgentBrowserWindow sessionId="s1" />)
      apply(notice())
      const live = () => screen.getByTestId('browser-live').getAttribute('data-live')
      expect(live()).toBe('true')
      act(() => vi.advanceTimersByTime(8000))
      expect(live()).toBe('false')
      apply(notice({ kind: 'frame', screenshot: frame2 }), Date.now())
      act(() => vi.advanceTimersByTime(1000))
      expect(live()).toBe('true')
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides on request and goes when the browser closes', async () => {
    const onHide = vi.fn(() => useBrowserToolMirror.getState().clear('s1'))
    render(<AgentBrowserWindow sessionId="s1" onHide={onHide} />)
    apply(notice())
    fireEvent.click(screen.getByTestId('abw-hide'))
    expect(onHide).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('agent-browser-window')).toBeNull())
    apply(notice())
    expect(screen.getByTestId('agent-browser-window')).toBeTruthy()
    apply(notice({ kind: 'closed', screenshot: null }))
    expect(screen.queryByTestId('agent-browser-window')).toBeNull()
  })

  it('cannot be hidden from the user who has control: Flint waits for them', () => {
    render(<AgentBrowserWindow sessionId="s1" onHide={vi.fn()} />)
    apply(notice())
    state({ control: 'user' })
    expect(screen.queryByTestId('abw-hide')).toBeNull()
  })

  it('shows only the conversation it was given', () => {
    render(<AgentBrowserWindow sessionId="s2" />)
    apply(notice())
    expect(screen.queryByTestId('agent-browser-window')).toBeNull()
  })

  it('says it is waiting when it has facts but no picture yet', () => {
    render(<AgentBrowserWindow sessionId="s1" />)
    apply(notice({ screenshot: null }))
    expect(screen.queryByTestId('agent-page')).toBeNull()
    expect(screen.getByText('Waiting for the first picture of the page…')).toBeInTheDocument()
  })
})

describe('the Cowork output tab', () => {
  const props = {
    active: null,
    onSelect: vi.fn(),
    changeCount: 0,
    additions: 0,
    deletions: 0,
    activity: { running: 0, queued: 0, finished: 0 } as never,
    presentation: 'tabs' as const,
  }

  it('offers an "Agent browser" tab only while the agent has a browser open', () => {
    const { rerender } = render(<CoworkRailToolbar {...props} />)
    expect(screen.queryByLabelText('Agent browser')).toBeNull()
    rerender(<CoworkRailToolbar {...props} agentBrowser />)
    expect(screen.getByLabelText('Agent browser')).toBeTruthy()
  })

  it('selects it like any other tab', () => {
    const onSelect = vi.fn()
    render(<CoworkRailToolbar {...props} onSelect={onSelect} agentBrowser />)
    fireEvent.click(screen.getByLabelText('Agent browser'))
    expect(onSelect).toHaveBeenCalledWith('browser')
  })

  it('marks it pressed when it is the open tab', () => {
    render(<CoworkRailToolbar {...props} active="browser" agentBrowser />)
    expect(screen.getByLabelText('Agent browser').getAttribute('aria-pressed')).toBe('true')
  })
})
