import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))

import { BrowserFrame } from '../BrowserFrame'
import type { BrowserControl } from '../BrowserControlPill'

const spies = () => ({
  onSelectTab: vi.fn(),
  onCloseTab: vi.fn(),
  onNewTab: vi.fn(),
  onBack: vi.fn(),
  onForward: vi.fn(),
  onReload: vi.fn(),
  onGo: vi.fn(),
  onTakeOver: vi.fn(),
  onHandBack: vi.fn(),
  onEnlarge: vi.fn(),
})
type Props = React.ComponentProps<typeof BrowserFrame>

const TABS = [
  { id: 't1', title: 'Acme Weather' },
  { id: 't2', title: 'Acme Docs' },
  { id: 't3', title: '' },
]

function show(over: Partial<Props> = {}) {
  const on = spies()
  const props: Props = {
    label: 'Browser',
    tabs: TABS,
    activeId: 't1',
    address: 'http://localhost:5173/today',
    canBack: true,
    canForward: true,
    control: 'user',
    enlarged: false,
    children: <p>the page</p>,
    ...on,
    ...over,
  }
  const view = render(<BrowserFrame {...props} />)
  return { on, change: (next: Partial<Props>) => view.rerender(<BrowserFrame {...props} {...next} />) }
}
const tab = (name: string) => screen.getByRole('tab', { name })
const address = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Address' })

describe('the tabs', () => {
  it('names each one, marks the one in front, and says which page it switches', () => {
    show()
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Acme Weather',
      'Acme Docs',
      'New tab',
    ])
    expect(tab('Acme Weather')).toHaveAttribute('aria-selected', 'true')
    expect(tab('Acme Docs')).toHaveAttribute('aria-selected', 'false')
    const page = screen.getByRole('tabpanel')
    expect(tab('Acme Weather')).toHaveAttribute('aria-controls', page.id)
    expect(page).toHaveAccessibleName('Acme Weather')
  })

  it('switches, closes and opens them', async () => {
    const { on } = show()
    await userEvent.click(tab('Acme Docs'))
    expect(on.onSelectTab).toHaveBeenCalledWith('t2')
    await userEvent.click(screen.getByRole('button', { name: 'Close Acme Docs' }))
    expect(on.onCloseTab).toHaveBeenCalledWith('t2')
    // The click on the cross is not one on the tab.
    expect(on.onSelectTab).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(on.onNewTab).toHaveBeenCalledTimes(1)
    fireEvent(tab('Acme Docs'), new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(on.onCloseTab).toHaveBeenCalledTimes(2)
  })

  it('takes one stop with Tab, and the arrow keys go through them', async () => {
    const { on } = show()
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1])
    tab('Acme Weather').focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(tab('Acme Docs')).toHaveFocus()
    expect(on.onSelectTab).toHaveBeenLastCalledWith('t2')
    await userEvent.keyboard('{End}')
    expect(tab('New tab')).toHaveFocus()
    // Round and round.
    await userEvent.keyboard('{ArrowRight}')
    expect(tab('Acme Weather')).toHaveFocus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(tab('New tab')).toHaveFocus()
    await userEvent.keyboard('{Home}{Delete}')
    expect(on.onCloseTab).toHaveBeenCalledWith('t1')
  })

  it('leaves the keyboard at the tab that comes to the front when one is closed', async () => {
    const { on, change } = show()
    tab('Acme Weather').focus()
    await userEvent.keyboard('{Delete}')
    expect(on.onCloseTab).toHaveBeenCalledWith('t1')
    // The agent's browser needs a moment before the tab is gone.
    change({ tabs: TABS, activeId: 't1' })
    expect(tab('Acme Weather')).toHaveFocus()
    change({ tabs: TABS.slice(1), activeId: 't2' })
    expect(tab('Acme Docs')).toHaveFocus()
    // One that goes by itself takes no focus from anything.
    address().focus()
    change({ tabs: TABS.slice(2), activeId: 't3' })
    expect(address()).toHaveFocus()
  })

  it('offers no new tab when there are as many as there may be', () => {
    show({ canAdd: false })
    expect(screen.queryByRole('button', { name: 'New tab' })).toBeNull()
  })
})

describe('the address', () => {
  it('goes where the user says, and shows what was typed until the page is there', async () => {
    const { on, change } = show()
    await userEvent.click(address())
    await userEvent.keyboard('localhost:5173/docs{Enter}')
    expect(on.onGo).toHaveBeenCalledWith('http://localhost:5173/docs')
    expect(address()).toHaveValue('http://localhost:5173/docs')
    // Sent on elsewhere: the page's own address is the truth.
    change({ address: 'http://localhost:5173/docs/start' })
    expect(address()).toHaveValue('http://localhost:5173/docs/start')
  })

  it('is typed over at once when the page did not go there', async () => {
    const { on } = show()
    await userEvent.click(address())
    await userEvent.keyboard('example.com{Enter}')
    expect(address()).toHaveValue('https://example.com/')
    await act(async () => void (await new Promise((r) => requestAnimationFrame(r))))
    await userEvent.keyboard('localhost:5173/{Enter}')
    expect(on.onGo).toHaveBeenLastCalledWith('http://localhost:5173/')
  })

  it('says so when it is no address, and sends nothing anywhere', async () => {
    const { on } = show()
    await userEvent.click(address())
    await userEvent.keyboard('how warm is it{Enter}')
    expect(on.onGo).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('That is not a web address.')
    expect(address()).toBeInvalid()
    expect(address()).toHaveValue('how warm is it')
    await userEvent.keyboard('x')
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    expect(address()).toBeValid()
  })

  it('keeps what is being typed when the page moves on by itself', async () => {
    const { change } = show()
    await userEvent.click(address())
    await userEvent.keyboard('localhost:51')
    change({ address: 'http://localhost:5173/somewhere-else' })
    expect(address()).toHaveValue('localhost:51')
  })

  it('goes back to where the page is with Escape, which then reaches nothing else', async () => {
    const outside = vi.fn()
    window.addEventListener('keydown', outside)
    show()
    await userEvent.click(address())
    await userEvent.keyboard('nowhere')
    outside.mockClear()
    await userEvent.keyboard('{Escape}')
    expect(address()).toHaveValue('http://localhost:5173/today')
    expect(outside).not.toHaveBeenCalled()
    // With nothing typed it is not the address bar's key.
    await userEvent.keyboard('{Escape}')
    expect(outside).toHaveBeenCalledTimes(1)
    window.removeEventListener('keydown', outside)
  })

  it('forgets what was typed in one tab when another comes to the front', async () => {
    const { change } = show()
    await userEvent.click(address())
    await userEvent.keyboard('half an addr{Enter}')
    expect(address()).toBeInvalid()
    change({ activeId: 't2', address: 'http://localhost:5174/' })
    expect(address()).toHaveValue('http://localhost:5174/')
    expect(address()).toBeValid()
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    // Whoever brought the other tab there, the cursor stays where it was.
    expect(address()).toHaveFocus()
    change({})
    expect(address()).toBeValid()
  })

  it('has back, forward and reload, each only where it does something', async () => {
    const { on, change } = show({ canForward: false })
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(on.onBack).toHaveBeenCalledTimes(1)
    expect(on.onReload).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Forward' })).toBeDisabled()
    change({ canForward: true, address: '' })
    await userEvent.click(screen.getByRole('button', { name: 'Forward' }))
    expect(on.onForward).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Reload' })).toBeDisabled()
  })
})

describe('while Flint has control', () => {
  it('the window can be read and does nothing, and says what to do first', async () => {
    const { on } = show({ control: 'flint' })
    await userEvent.click(tab('Acme Docs'))
    await userEvent.click(screen.getByRole('button', { name: 'Close Acme Docs' }))
    tab('Acme Weather').focus()
    await userEvent.keyboard('{ArrowRight}{Delete}')
    // The names of the others can still be read one by one.
    expect(tab('Acme Docs')).toHaveFocus()
    for (const name of ['Back', 'Forward', 'Reload', 'New tab']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(address()).toHaveAttribute('readonly')
    fireEvent.submit(address().form!)
    for (const fn of [on.onSelectTab, on.onCloseTab, on.onGo]) expect(fn).not.toHaveBeenCalled()
    expect(tab('Acme Docs')).toHaveAttribute('aria-disabled', 'true')
    expect(address()).toHaveAttribute('title', 'Take over to use the browser')
  })

  it('takes away an address that was being typed when it got control', async () => {
    const { change } = show()
    await userEvent.click(address())
    await userEvent.keyboard('half an addr{Enter}')
    expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
    change({ control: 'flint' })
    expect(address()).toHaveValue('http://localhost:5173/today')
    // And with it what was said about it, for good.
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
    change({ control: 'user' })
    expect(screen.getByRole('alert')).toBeEmptyDOMElement()
  })
})

describe('the pill', () => {
  const pill = () => screen.getByRole('group', { name: 'Who has control' })
  const button = (name: string) => within(pill()).getByRole('button', { name })

  it('passes control over and back, on the same button', async () => {
    const { on, change } = show({ control: 'flint' })
    expect(within(pill()).getByRole('status')).toHaveTextContent('Flint has control')
    const pass = button('Take over')
    await userEvent.click(pass)
    expect(on.onTakeOver).toHaveBeenCalledTimes(1)
    change({ control: 'user' })
    expect(within(pill()).getByRole('status')).toHaveTextContent('You have control')
    // Still the element that has the focus.
    expect(button('Hand back')).toBe(pass)
    expect(pass).toHaveFocus()
    await userEvent.click(pass)
    expect(on.onHandBack).toHaveBeenCalledTimes(1)
  })

  it('says that Flint is waiting, only to the user who has control', () => {
    const { change } = show({ control: 'user', waiting: true })
    expect(pill()).toHaveTextContent('Flint is waiting')
    change({ control: 'user', waiting: false })
    expect(pill()).not.toHaveTextContent('Flint is waiting')
    change({ control: 'flint', waiting: true })
    expect(pill()).not.toHaveTextContent('Flint is waiting')
  })

  it('makes the view large and brings it back', async () => {
    const { on, change } = show()
    await userEvent.click(button('Enlarge'))
    expect(on.onEnlarge).toHaveBeenLastCalledWith(true)
    change({ enlarged: true })
    await userEvent.click(button('Back to normal size'))
    expect(on.onEnlarge).toHaveBeenLastCalledWith(false)
  })

  it('has nothing about control in a browser no agent uses', () => {
    show({ control: 'none' })
    expect(within(pill()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Enlarge'])
    expect(within(pill()).queryByRole('status')).toBeNull()
  })

  it('says whether something happens, where that is known', () => {
    const { change } = show({ control: 'flint', live: true })
    expect(screen.getByRole('img', { name: 'Live' })).toBeInTheDocument()
    change({ control: 'flint', live: false })
    expect(screen.getByRole('img', { name: 'Idle' })).toBeInTheDocument()
    change({ control: 'flint', live: undefined })
    expect(screen.queryByTestId('browser-live')).toBeNull()
  })
})

describe('the page', () => {
  it('has the reason something was not done read out above it, and what Flint does below', () => {
    const { change } = show({ notice: 'Nothing answers at that address.', status: 'Last action: click Save' })
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing answers at that address.')
    expect(screen.getByText('Last action: click Save')).toBeInTheDocument()
    expect(screen.getByText('the page')).toBeVisible()
    change({ address: '', status: 'Last action: click Save' })
    expect(screen.queryByText('Last action: click Save')).toBeNull()
  })

  it('is the start page in a tab that is nowhere yet, the other pages kept', () => {
    const { change } = show({ activeId: 't3', address: '' })
    expect(screen.getByTestId('browser-start-page')).toBeInTheDocument()
    expect(screen.getByText('the page')).not.toBeVisible()
    change({ activeId: 't1', address: 'http://localhost:5173/' })
    expect(screen.queryByTestId('browser-start-page')).toBeNull()
    expect(screen.getByText('the page')).toBeVisible()
  })

  it('a tab the user opens has the cursor in the address', async () => {
    function Window() {
      const [tabs, setTabs] = useState([{ id: 't1', title: 'One' }])
      const [activeId, setActive] = useState('t1')
      const add = () => {
        setTabs((all) => [...all, { id: `t${all.length + 1}`, title: '' }])
        setActive(`t${tabs.length + 1}`)
      }
      return (
        <>
          <button onClick={add}>by Flint</button>
          <BrowserFrame
            {...spies()}
            label="Browser"
            tabs={tabs}
            activeId={activeId}
            address={activeId === 't1' ? 'http://localhost:5173/' : ''}
            canBack={false}
            canForward={false}
            control={'user' as BrowserControl}
            enlarged={false}
            onNewTab={add}
          >
            <p>the page</p>
          </BrowserFrame>
        </>
      )
    }
    render(<Window />)
    await userEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(address()).toHaveFocus()
    // One that came by itself leaves the focus where it is.
    const other = screen.getByRole('button', { name: 'by Flint' })
    await userEvent.click(other)
    expect(other).toHaveFocus()
  })
})

describe('the start page', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('shows the time and the date, and moves with the minute', () => {
    vi.setSystemTime(new Date(2026, 11, 30, 17, 46, 41))
    show({ address: '' })
    expect(screen.getByTestId('start-clock')).toHaveTextContent('5:46')
    expect(screen.getByText('PM')).toBeInTheDocument()
    expect(screen.getByTestId('start-date')).toHaveTextContent('Wed, Dec 30')
    act(() => vi.advanceTimersByTime(20_000))
    expect(screen.getByTestId('start-clock')).toHaveTextContent('5:47')
    act(() => vi.advanceTimersByTime(60_000))
    expect(screen.getByTestId('start-clock')).toHaveTextContent('5:48')
  })

  it('asks nothing of any site, and its drawings are not read out', () => {
    show({ address: '' })
    const page = screen.getByTestId('browser-start-page')
    expect(page.querySelector('iframe, link, script')).toBeNull()
    // Flint's own mark, out of the app.
    expect([...page.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual(['/images/flint-mark.png'])
    expect(page.querySelectorAll('[aria-hidden="true"] svg').length).toBeGreaterThan(8)
    expect(within(page).queryAllByRole('button')).toEqual([])
  })
})
