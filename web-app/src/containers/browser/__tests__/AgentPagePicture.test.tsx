import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen } from '@testing-library/react'

const { invoke, mac } = vi.hoisted(() => ({ invoke: vi.fn(), mac: { is: false } }))
vi.mock('@/lib/backend', () => ({ invokeCommand: invoke }))
vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('@/lib/shortcuts', async (original) => ({
  ...(await original<object>()),
  get isMac() {
    return mac.is
  },
}))

import { AgentPagePicture } from '../AgentPagePicture'
import { useBrowserToolMirror } from '@/hooks/useBrowserToolMirror'
import type { BrowserInput } from '@/lib/browserInput'

const shot = 'data:image/jpeg;base64,AAAA'
const BOX = { left: 100, top: 50, width: 800, height: 400 }

const on = { onAspect: vi.fn(), onLeave: vi.fn(), onAddress: vi.fn(), onNewTab: vi.fn(), onRefused: vi.fn() }
const outside = vi.fn()

function show(hands = true) {
  return render(
    <div onKeyDown={outside} onKeyUp={outside}>
      <AgentPagePicture sessionId="s1" run="r1" hands={hands} {...on} />
    </div>
  )
}
const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: "The page in the agent's browser" })
/** Everything the browser was sent so far, in order. */
const sent = () =>
  invoke.mock.calls
    .filter(([command]) => command === 'browser_tool_input')
    .flatMap(([, args]) => (args as { events: BrowserInput[] }).events)
const did = () =>
  invoke.mock.calls
    .filter(([command]) => command === 'browser_tool_act')
    .map(([, args]) => (args as { action: unknown }).action)
/** Let what was sent be answered. */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
// jsdom has no PointerEvent, so testing-library's would come without a place.
const pointer = (type: string, x: number, y: number, over: MouseEventInit = {}) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, ...over })
  fireEvent(field(), e)
  return e
}
/** A character the field worked out for a key, as a browser delivers it. */
const typed = (text: string) => fireEvent.input(field(), { target: { value: text } })

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(null)
  mac.is = false
  outside.mockReset()
  for (const fn of Object.values(on)) fn.mockReset()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(BOX as DOMRect)
  useBrowserToolMirror.setState({ byId: {} })
  useBrowserToolMirror.getState().apply({
    sessionId: 's1',
    runId: 'r1',
    kind: 'action',
    action: 'click e1',
    url: 'http://127.0.0.1:5173/',
    title: 'Form',
    screenshot: shot,
  })
})

describe('the page as a picture', () => {
  it('is only ever an image, and takes nothing while Flint has control', () => {
    show(false)
    expect(screen.getByTestId('agent-page')).toHaveAttribute('src', shot)
    expect(document.querySelector('iframe, webview, object, embed, input, textarea')).toBeNull()
  })

  it('says how wide it is for its height once it is there', () => {
    show(false)
    const img = screen.getByTestId('agent-page')
    Object.defineProperties(img, { naturalWidth: { value: 1264 }, naturalHeight: { value: 632 } })
    fireEvent.load(img)
    fireEvent.load(img)
    expect(on.onAspect).toHaveBeenCalledTimes(1)
    expect(on.onAspect).toHaveBeenCalledWith(2)
  })

  it('says it is waiting when there is no picture yet', () => {
    useBrowserToolMirror.setState({ byId: {} })
    show(false)
    expect(screen.getByText('Waiting for the first picture of the page…')).toBeInTheDocument()
  })
})

describe('the mouse', () => {
  it('goes to the same place on the page, and gives it the keyboard', async () => {
    show()
    pointer('pointerdown', 300, 150)
    pointer('pointerup', 300, 150)
    await settle()
    expect(sent()).toEqual([
      { type: 'down', x: 0.25, y: 0.25, button: 0, clicks: 1, mods: 0 },
      { type: 'up', x: 0.25, y: 0.25, button: 0, clicks: 1, mods: 0 },
    ])
    expect(invoke).toHaveBeenCalledWith('browser_tool_input', expect.objectContaining({ run: 'r1' }))
    expect(field()).toHaveFocus()
  })

  it('counts a double click, and not two clicks far apart', async () => {
    show()
    for (const x of [300, 301, 500]) {
      pointer('pointerdown', x, 150)
      pointer('pointerup', x, 150)
    }
    await settle()
    expect(sent().filter((e) => e.type === 'down').map((e) => 'clicks' in e && e.clicks)).toEqual([1, 2, 1])
  })

  it('knows the other buttons, the keys held with them, and a drag', async () => {
    show()
    const press = pointer('pointerdown', 500, 250, { button: 2, ctrlKey: true, shiftKey: true })
    pointer('pointermove', 900, 450, { buttons: 1 })
    await settle()
    expect(sent()[0]).toMatchObject({ type: 'down', button: 2, mods: 10 })
    expect(sent()[1]).toEqual({ type: 'move', x: 1, y: 1, buttons: 1, mods: 0 })
    // The field places no cursor of its own, and has no menu of its own.
    expect(press.defaultPrevented).toBe(true)
    expect(pointer('contextmenu', 500, 250).defaultPrevented).toBe(true)
  })

  it('scrolls the page and not the app around it', async () => {
    show()
    const wheel = (over: WheelEventInit) => {
      const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 500, clientY: 250, ...over })
      fireEvent(field(), e)
      return e
    }
    expect(wheel({ deltaY: 120 }).defaultPrevented).toBe(true)
    await settle()
    // A mouse that counts in lines.
    wheel({ deltaY: 3, deltaMode: 1 })
    await settle()
    expect(sent()).toEqual([
      { type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120, mods: 0 },
      { type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 96, mods: 0 },
    ])
  })
})

describe('the keyboard', () => {
  it('types what the field made of a key, and keeps nothing of it', async () => {
    show()
    fireEvent.keyDown(field(), { key: 'a', code: 'KeyA', keyCode: 65 })
    typed('a')
    fireEvent.keyUp(field(), { key: 'a', code: 'KeyA', keyCode: 65 })
    await settle()
    expect(sent()).toEqual([
      { type: 'keyDown', key: 'a', code: 'KeyA', vk: 65, repeat: false, mods: 0, text: 'a' },
      { type: 'keyUp', key: 'a', code: 'KeyA', vk: 65, mods: 0 },
    ])
    expect(field()).toHaveValue('')
  })

  it('passes a dead key on as the letter it became', async () => {
    show()
    fireEvent.keyDown(field(), { key: 'Dead', code: 'Quote', keyCode: 222 })
    fireEvent.keyDown(field(), { key: 'e', code: 'KeyE', keyCode: 69 })
    typed('é')
    await settle()
    expect(sent()).toEqual([
      { type: 'keyDown', key: 'é', code: 'KeyE', vk: 69, repeat: false, mods: 0, text: 'é' },
    ])
  })

  it('types a character that needs AltGr, not a shortcut', async () => {
    show()
    const e = createEvent.keyDown(field(), { key: '@', code: 'KeyQ', keyCode: 81, ctrlKey: true, altKey: true })
    Object.defineProperty(e, 'getModifierState', { value: (k: string) => k === 'AltGraph' })
    fireEvent(field(), e)
    expect(e.defaultPrevented).toBe(false)
    typed('@')
    await settle()
    expect(sent()).toEqual([
      { type: 'keyDown', key: '@', code: 'KeyQ', vk: 81, repeat: false, mods: 0, text: '@' },
    ])
  })

  it('passes keys that type nothing on, and Enter and Tab as what they do', async () => {
    show()
    for (const [key, keyCode] of [['ArrowDown', 40], ['Enter', 13], ['Tab', 9]] as const) {
      expect(fireEvent.keyDown(field(), { key, code: key, keyCode })).toBe(false)
    }
    await settle()
    expect(sent().map((e) => 'key' in e && [e.key, 'text' in e ? e.text : undefined])).toEqual([
      ['ArrowDown', undefined],
      ['Enter', '\r'],
      ['Tab', '\t'],
    ])
  })

  it('passes what an input method wrote on once, when it is done', async () => {
    show()
    fireEvent.keyDown(field(), { key: 'Process', code: 'KeyN', keyCode: 229 })
    fireEvent.compositionStart(field())
    const partly = new InputEvent('input', { bubbles: true })
    Object.defineProperty(partly, 'isComposing', { value: true })
    field().value = 'に'
    fireEvent(field(), partly)
    expect(sent()).toEqual([])
    field().value = '日本'
    fireEvent.compositionEnd(field())
    // On a Mac the Enter that ended it comes after that, and is not one for the page.
    fireEvent.keyDown(field(), { key: 'Enter', code: 'Enter', keyCode: 229 })
    await settle()
    expect(sent()).toEqual([{ type: 'text', text: '日本' }])
    expect(field()).toHaveValue('')
  })

  it('pastes as one text, from the paste itself and not from the shortcut', async () => {
    show()
    expect(fireEvent.keyDown(field(), { key: 'v', code: 'KeyV', keyCode: 86, ctrlKey: true })).toBe(true)
    fireEvent.paste(field(), { clipboardData: { getData: () => 'two\nlines' } })
    await settle()
    expect(sent()).toEqual([{ type: 'text', text: 'two\nlines' }])
  })

  it('leaves the page with F6, so nobody is caught in it', () => {
    show()
    expect(field()).toHaveAccessibleDescription('Keys go to the page. Press F6 to leave it.')
    fireEvent.keyDown(field(), { key: 'F6', code: 'F6', keyCode: 117 })
    expect(on.onLeave).toHaveBeenCalledTimes(1)
    expect(sent()).toEqual([])
  })

  it('shows how to leave to whoever comes in with the keyboard, until they use it', () => {
    show()
    const hint = () => screen.queryByTestId('agent-page-hint')
    expect(hint()).toBeNull()
    act(() => field().focus())
    expect(hint()).toHaveTextContent('Keys go to the page. Press F6 to leave it.')
    fireEvent.keyDown(field(), { key: 'a', code: 'KeyA', keyCode: 65 })
    expect(hint()).toBeNull()
    // A click in the page says nothing: the mouse leaves as it came.
    act(() => field().blur())
    pointer('pointerdown', 300, 150)
    expect(field()).toHaveFocus()
    expect(hint()).toBeNull()
  })

  it('keeps the shortcuts of a browser: address, reload, new tab, back and forward', async () => {
    show()
    const key = (init: KeyboardEventInit & { keyCode?: number }) => fireEvent.keyDown(field(), init)
    key({ key: 'l', ctrlKey: true })
    key({ key: 'd', altKey: true })
    expect(on.onAddress).toHaveBeenCalledTimes(2)
    key({ key: 'F5' })
    key({ key: 'r', ctrlKey: true })
    key({ key: 't', ctrlKey: true })
    key({ key: 'ArrowLeft', altKey: true })
    key({ key: 'ArrowRight', altKey: true })
    await settle()
    expect(did()).toEqual([
      { type: 'reload' },
      { type: 'reload' },
      { type: 'back' },
      { type: 'forward' },
    ])
    // The window opens the tab, and puts the keyboard into its address.
    expect(on.onNewTab).toHaveBeenCalledTimes(1)
    expect(sent()).toEqual([])
  })

  it('takes Alt with a letter for a shortcut of the page, except where it types', async () => {
    const alt = { key: 'f', code: 'KeyF', keyCode: 70, altKey: true }
    const { unmount } = show()
    expect(fireEvent.keyDown(field(), alt)).toBe(false)
    // The number pad spells out a character with Alt.
    expect(fireEvent.keyDown(field(), { key: '1', code: 'Numpad1', keyCode: 97, altKey: true })).toBe(true)
    await settle()
    expect(sent()).toEqual([{ type: 'keyDown', key: 'f', code: 'KeyF', vk: 70, repeat: false, mods: 1 }])
    unmount()
    mac.is = true
    show()
    expect(fireEvent.keyDown(field(), alt)).toBe(true)
  })

  it('lets go of the keys and the button the page takes to be down when the user goes elsewhere', async () => {
    show()
    act(() => field().focus())
    fireEvent.keyDown(field(), { key: 'Shift', code: 'ShiftLeft', keyCode: 16, shiftKey: true })
    fireEvent.keyDown(field(), { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, shiftKey: true })
    fireEvent.keyUp(field(), { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, shiftKey: true })
    act(() => field().blur())
    pointer('pointerdown', 300, 150)
    pointer('pointercancel', 300, 150)
    await settle()
    expect(sent().map((e) => ('key' in e ? `${e.type} ${e.key}` : e.type))).toEqual([
      'keyDown Shift',
      'keyDown ArrowDown',
      'keyUp ArrowDown',
      'keyUp Shift',
      'down',
      'up',
    ])
  })

  it('has them on Cmd on a Mac, where Ctrl belongs to the page', async () => {
    mac.is = true
    show()
    fireEvent.keyDown(field(), { key: 'r', metaKey: true })
    fireEvent.keyDown(field(), { key: 't', code: 'KeyT', keyCode: 84, ctrlKey: true })
    await settle()
    expect(did()).toEqual([{ type: 'reload' }])
    expect(sent()).toMatchObject([{ type: 'keyDown', key: 't', mods: 2 }])
  })

  it('copies out of the page to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    invoke.mockImplementation(async (command: string) => (command === 'browser_tool_act' ? 'an order number' : null))
    show()
    fireEvent.keyDown(field(), { key: 'c', ctrlKey: true })
    await settle()
    fireEvent.keyDown(field(), { key: 'x', ctrlKey: true })
    await settle()
    expect(did()).toEqual([{ type: 'copy', cut: false }, { type: 'copy', cut: true }])
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith('an order number')
  })

  it("does not set off the app's own shortcuts", () => {
    show()
    fireEvent.keyDown(field(), { key: 'k', code: 'KeyK', keyCode: 75, ctrlKey: true })
    fireEvent.keyUp(field(), { key: 'k', code: 'KeyK', keyCode: 75, ctrlKey: true })
    expect(outside).not.toHaveBeenCalled()
  })
})

describe('what the page asks', () => {
  const prompt = (is: unknown) =>
    act(() =>
      useBrowserToolMirror.getState().apply({
        sessionId: 's1',
        runId: 'r1',
        kind: 'state',
        state: { control: 'user', tabs: [], address: '', prompt: is },
      })
    )

  it('its question is put to the user in its own words, and answered', async () => {
    show()
    prompt({ kind: 'dialog', dialog: 'confirm', message: 'Send the order?\nIt costs <b>5</b>.', text: '' })
    const dialog = screen.getByRole('alertdialog', { name: 'The page says' })
    // Its words are text, never markup.
    expect(dialog).toHaveAccessibleDescription(/^Send the order\?\s+It costs <b>5<\/b>\.$/)
    expect(screen.getByRole('button', { name: 'OK' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    await settle()
    expect(did()).toEqual([{ type: 'answer', accept: true }])
    // The page goes on, and the keyboard is with it again.
    expect(field()).toHaveFocus()
  })

  it('is refused with the button or with Escape', async () => {
    show()
    prompt({ kind: 'dialog', dialog: 'confirm', message: 'Sure?', text: '' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    await settle()
    expect(did()).toEqual([{ type: 'answer', accept: false }, { type: 'answer', accept: false }])
  })

  it('a notice has one answer, whichever way it is put away', async () => {
    show()
    prompt({ kind: 'dialog', dialog: 'alert', message: 'Saved', text: '' })
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    await settle()
    expect(did()).toEqual([{ type: 'answer', accept: true }])
  })

  it('asks for a text with what the page suggests', async () => {
    show()
    prompt({ kind: 'dialog', dialog: 'prompt', message: 'Name?', text: 'Ada' })
    const answer = screen.getByRole('textbox', { name: 'Your answer' })
    expect(answer).toHaveValue('Ada')
    expect(answer).toHaveFocus()
    fireEvent.change(answer, { target: { value: 'Grace' } })
    fireEvent.submit(answer.closest('form')!)
    await settle()
    expect(did()).toEqual([{ type: 'answer', accept: true, text: 'Grace' }])
  })

  it('a question right after another begins afresh', () => {
    show()
    prompt({ kind: 'dialog', seq: 1, dialog: 'prompt', message: 'First name?', text: '' })
    const answer = () => screen.getByRole('textbox', { name: 'Your answer' })
    fireEvent.change(answer(), { target: { value: 'Ada' } })
    act(() => field().focus())
    prompt({ kind: 'dialog', seq: 2, dialog: 'prompt', message: 'Last name?', text: 'none' })
    expect(answer()).toHaveValue('none')
    expect(answer()).toHaveFocus()
  })

  const OPTIONS = [
    { label: 'Pick a city', group: '', disabled: true, selected: false },
    { label: 'Berlin', group: 'Europe', disabled: false, selected: false },
    { label: 'Bern', group: 'Europe', disabled: false, selected: true },
    { label: 'Osaka', group: 'Asia', disabled: false, selected: false },
  ]
  const list = () => prompt({ kind: 'list', x: 0.1, y: 0.2, width: 0.3, height: 0.05, options: OPTIONS })
  const chosen = () => screen.getByRole('option', { selected: true }).textContent

  it('a dropdown list is offered where the field is, with the choice so far', async () => {
    show()
    list()
    expect(screen.getByRole('listbox', { name: 'Choose an option' })).toHaveFocus()
    expect(chosen()).toBe('Bern')
    expect(screen.getByRole('option', { name: 'Bern' }).querySelector('svg')).not.toBeNull()
    expect(screen.getByRole('option', { name: 'Osaka' }).querySelector('svg')).toBeNull()
    expect(screen.getByRole('listbox').style.top).toBe('25%')
    fireEvent.click(screen.getByRole('option', { name: 'Osaka' }))
    await settle()
    expect(did()).toEqual([{ type: 'pick', index: 3 }])
  })

  it('it works with the keyboard, past what cannot be chosen', async () => {
    show()
    list()
    const box = screen.getByRole('listbox')
    const press = (key: string) => fireEvent.keyDown(box, { key })
    press('Home')
    expect(chosen()).toBe('Berlin')
    press('ArrowUp')
    expect(chosen()).toBe('Berlin')
    press('End')
    expect(chosen()).toBe('Osaka')
    // A letter goes to the next name that begins with it, round and round.
    press('b')
    expect(chosen()).toBe('Berlin')
    press('b')
    expect(chosen()).toBe('Bern')
    expect(box).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { selected: true }).id)
    press('Enter')
    press('Escape')
    fireEvent.click(screen.getByRole('option', { name: 'Pick a city' }))
    await settle()
    expect(did()).toEqual([{ type: 'pick', index: 2 }, { type: 'pick' }])
  })

  it('a click beside it puts it away', async () => {
    show()
    list()
    fireEvent(
      screen.getByRole('listbox').parentElement!,
      new MouseEvent('pointerdown', { bubbles: true })
    )
    await settle()
    expect(did()).toEqual([{ type: 'pick' }])
  })

  it('it opens above a field in the lower half', () => {
    show()
    prompt({ kind: 'list', x: 0.9, y: 0.75, width: 0.1, height: 0.05, options: OPTIONS })
    const { style } = screen.getByRole('listbox')
    expect([style.bottom, style.top, style.left]).toEqual(['25%', '', '70%'])
  })
})

it('hands what the browser refused on, with what was waiting behind it dropped', async () => {
  invoke.mockRejectedValueOnce({ code: 'notInControl' })
  show()
  pointer('pointerdown', 300, 150)
  pointer('pointerup', 300, 150)
  await settle()
  expect(on.onRefused).toHaveBeenCalledWith({ code: 'notInControl' })
  expect(sent()).toHaveLength(1)
  invoke.mockRejectedValueOnce({ code: 'download' })
  fireEvent.keyDown(field(), { key: 'F5' })
  await settle()
  expect(on.onRefused).toHaveBeenLastCalledWith({ code: 'download' })
})
