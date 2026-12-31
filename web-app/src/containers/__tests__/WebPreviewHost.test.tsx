import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useWebPreview } from '@/hooks/useWebPreview'

const { openUrl, createWebviewWindow } = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  createWebviewWindow: vi.fn().mockResolvedValue({ label: 'x' }),
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({
    opener: () => ({ openUrl }),
    window: () => ({ createWebviewWindow }),
  }),
}))
vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))

import { WebPreviewHost } from '../WebPreviewHost'
import { useBrowserVerify } from '@/hooks/useBrowserVerify'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useCoworkView } from '@/hooks/useCoworkView'

const button = (name: string) => screen.getByRole('button', { name })
const pane = () => screen.getByTestId('wp-window')
/** Open the pane's menu and choose from it. */
const choose = async (name: string) => {
  await userEvent.click(button('More'))
  await userEvent.click(await screen.findByRole('menuitem', { name }))
}

describe('WebPreviewHost', () => {
  beforeEach(() => {
    openUrl.mockClear()
    createWebviewWindow.mockClear()
    useWebPreview.getState().close()
    useWebPreview.getState().setSurface('side')
  })

  it('renders nothing when closed', () => {
    const { container } = render(<WebPreviewHost />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a sandboxed iframe at the current url when open', () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    const frame = screen.getByTitle('https://a.com') as HTMLIFrameElement
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts')
    expect(frame.getAttribute('src')).toBe('https://a.com')
  })

  it('is a browser: the user goes somewhere, back, forward, and opens and closes tabs', async () => {
    useWebPreview.getState().openUrl('https://a.com/')
    render(<WebPreviewHost />)
    expect(screen.getByRole('tab')).toHaveTextContent('a.com')
    await userEvent.click(screen.getByRole('textbox', { name: 'Address' }))
    await userEvent.keyboard('b.com{Enter}')
    expect(screen.getByTitle('https://b.com/')).toBeInTheDocument()
    await userEvent.click(button('Back'))
    expect(useWebPreview.getState().url()).toBe('https://a.com/')
    expect(button('Back')).toBeDisabled()
    await userEvent.click(button('Forward'))
    expect(useWebPreview.getState().url()).toBe('https://b.com/')

    await userEvent.click(button('New tab'))
    expect(screen.getByTestId('browser-start-page')).toBeInTheDocument()
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    // The other tab is still there, page and all, behind this one.
    expect(screen.getByTitle('https://b.com/')).not.toBeVisible()
    await userEvent.click(screen.getByRole('tab', { name: 'b.com' }))
    expect(screen.getByTitle('https://b.com/')).toBeVisible()
    await userEvent.click(button('Close b.com'))
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['New tab'])
    await userEvent.click(button('Close New tab'))
    expect(useWebPreview.getState().open).toBe(false)
  })

  it('asks for the page again when the same address is entered', async () => {
    useWebPreview.getState().openUrl('https://a.com/')
    render(<WebPreviewHost />)
    await userEvent.click(screen.getByRole('textbox', { name: 'Address' }))
    await userEvent.keyboard('{Enter}')
    const [tab] = useWebPreview.getState().tabs
    expect([tab.history, tab.reloads]).toEqual([['https://a.com/'], 1])
  })

  it('does not request a favicon from the previewed origin', () => {
    useWebPreview.getState().openUrl('https://a.com')
    useWebPreview.setState({ surface: 'pip' })
    const { container } = render(<WebPreviewHost />)
    expect(container.querySelector('img[src*="favicon"]')).toBeNull()
    expect(screen.getAllByTestId('page-tab-icon').length).toBeGreaterThan(0)
  })

  it('never frames a page from the app origin', () => {
    useWebPreview.getState().openUrl(window.location.origin + '/x')
    render(<WebPreviewHost />)
    expect(screen.queryByTitle(window.location.origin + '/x')).toBeNull()
    expect(screen.queryByTestId('wp-same-origin')).not.toBeNull()
  })

  it('open-external delegates to opener.openUrl', async () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    await choose('Open in browser')
    expect(openUrl).toHaveBeenCalledWith('https://a.com')
  })

  it('pop-out creates an incognito webview window', async () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    await choose('Pop out to window')
    expect(createWebviewWindow).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://a.com', incognito: true })
    )
  })

  it('has no menu for a page that is nowhere yet', () => {
    useWebPreview.getState().openTab()
    render(<WebPreviewHost />)
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
  })

  it('floats, is moved with the keyboard, and goes back to the side', async () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    const page = screen.getByTitle('https://a.com')
    await userEvent.click(screen.getByTestId('wp-surface-toggle'))
    expect(pane()).toHaveAttribute('data-place', 'pip')
    const before = parseFloat(pane().style.left)
    screen.getByTestId('pip-drag').focus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(parseFloat(pane().style.left)).toBe(before - 16)
    await userEvent.click(screen.getByTestId('wp-surface-toggle'))
    expect(pane()).toHaveAttribute('data-place', 'side')
    // One and the same page, not loaded anew at each place.
    expect(screen.getByTitle('https://a.com')).toBe(page)
  })

  it('is shown large over the app like a dialog, and brought back', async () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(button('Enlarge'))
    expect(pane()).toHaveAttribute('data-place', 'large')
    expect(pane()).toHaveAttribute('aria-modal', 'true')
    // Tab goes round in it.
    const box = vi
      .spyOn(HTMLElement.prototype, 'getClientRects')
      .mockReturnValue([{}] as unknown as DOMRectList)
    await waitFor(() => expect(button('Back to normal size')).toHaveFocus())
    await userEvent.tab()
    expect(pane().contains(document.activeElement)).toBe(true)
    expect(button('Back to normal size')).not.toHaveFocus()
    box.mockRestore()
    await userEvent.keyboard('{Escape}')
    expect(pane()).toHaveAttribute('data-place', 'side')
    await userEvent.click(button('Enlarge'))
    fireEvent.click(screen.getByTestId('wp-scrim'))
    expect(pane()).toHaveAttribute('data-place', 'side')
  })

  it('Escape belongs to what lies over the large view first', async () => {
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    await userEvent.click(button('Enlarge'))
    await userEvent.click(button('More'))
    await screen.findByRole('menuitem', { name: 'Pop out to window' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Pop out to window' })).toBeNull())
    expect(pane()).toHaveAttribute('data-place', 'large')
    // An address being typed is taken back before the view.
    await userEvent.click(screen.getByRole('textbox', { name: 'Address' }))
    await userEvent.keyboard('b.co{Escape}')
    expect(pane()).toHaveAttribute('data-place', 'large')
    await userEvent.keyboard('{Escape}')
    expect(pane()).toHaveAttribute('data-place', 'side')
  })

  it('offers Verify in browser only for a local app, handing it to the Cowork Preview', async () => {
    useCoworkSessions.setState({ currentId: 's1' } as never)
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    await userEvent.click(button('More'))
    await screen.findByRole('menuitem', { name: 'Pop out to window' })
    expect(screen.queryByRole('menuitem', { name: 'Verify in browser' })).toBeNull()
    await userEvent.keyboard('{Escape}')
    act(() => useWebPreview.getState().openUrl('http://localhost:5173/'))
    await choose('Verify in browser')
    expect(useBrowserVerify.getState().draftUrl).toBe('http://localhost:5173/')
    expect(useCoworkView.getState().railBySession.s1).toEqual({ kind: 'preview' })
    // The preview itself is unchanged.
    expect(useWebPreview.getState().url()).toBe('http://localhost:5173/')
  })

  it('measures the pane on demand, not on every frame', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    useWebPreview.getState().openUrl('https://a.com')
    render(<WebPreviewHost />)
    // Initial measure is synchronous; an idle pane then schedules nothing.
    const initial = raf.mock.calls.length
    await new Promise((r) => setTimeout(r, 80))
    expect(raf.mock.calls.length).toBe(initial)
    expect(useWebPreview.getState().paneRect).not.toBeNull()
    // Something that can move the pane schedules exactly one measure.
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('resize'))
    expect(raf.mock.calls.length).toBe(initial + 1)
    raf.mockRestore()
  })
})
