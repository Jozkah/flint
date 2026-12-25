// Text typed but not sent stays on the device, and what Enter does in the box.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Shell } from '../shell/Shell'
import { app, go } from '../state/app'
import { attachments } from '../state/attachments'
import { live } from '../state/live'
import { startKeeping } from '../state/keep'
import { resetApp, useFixtures } from './helpers'

const T = { timeout: 5000 }
const box = () => screen.findByRole<HTMLTextAreaElement>('textbox', {}, T)
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })

function touch(on: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: on && query.includes('pointer: coarse'),
    addEventListener() {},
    removeEventListener() {},
  }))
}

beforeEach(() => {
  localStorage.clear()
  live.reset()
  attachments.reset()
})
afterEach(() => vi.unstubAllGlobals())

describe('a draft', () => {
  it('stays with its chat, over leaving it and a reload', async () => {
    useFixtures()
    resetApp({ name: 'chat', id: 'c1' })
    render(<Shell />)
    type(await box(), 'Half a thought')
    act(() => go({ name: 'cowork', id: 'w1' }))
    expect((await box()).value).toBe('')
    act(() => go({ name: 'chat', id: 'c1' }))
    expect((await box()).value).toBe('Half a thought')
    // A reload: everything in memory is gone.
    cleanup()
    render(<Shell />)
    expect((await box()).value).toBe('Half a thought')
  })

  it('follows you between Chat, Cowork and Room on the start page', async () => {
    useFixtures()
    resetApp({ name: 'home' })
    render(<Shell />)
    type(await box(), 'Look at the radar')
    act(() => app.set({ homeMode: 'cowork' }))
    expect((await box()).value).toBe('Look at the radar')
  })

  it('is gone once sent, also when the send opens another page', async () => {
    useFixtures({ 'chat.send': { kind: 'chat', id: 'c1', delivery: 'sent' } })
    resetApp({ name: 'home' })
    render(<Shell />)
    type(await box(), 'A new question')
    fireEvent.click(screen.getByRole('button', { name: 'Send Message' }))
    await waitFor(() => expect(app.get().route).toEqual({ name: 'chat', id: 'c1' }), T)
    act(() => go({ name: 'home' }))
    expect((await box()).value).toBe('')
  })

  it('is wiped when the device is unpaired', async () => {
    const stop = startKeeping()
    useFixtures()
    resetApp({ name: 'chat', id: 'c1' })
    render(<Shell />)
    type(await box(), 'Private')
    expect(JSON.stringify({ ...localStorage })).toContain('Private')
    act(() => app.set({ auth: 'unpaired' }))
    expect(JSON.stringify({ ...localStorage })).not.toContain('Private')
    stop()
  })

  it('still lasts for the visit when the browser refuses storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    try {
      useFixtures()
      resetApp({ name: 'chat', id: 'c1' })
      render(<Shell />)
      type(await box(), 'Kept anyway')
      act(() => go({ name: 'home' }))
      expect((await box()).value).toBe('')
      act(() => go({ name: 'chat', id: 'c1' }))
      expect((await box()).value).toBe('Kept anyway')
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('Enter in the message box', () => {
  const sent = (client: ReturnType<typeof useFixtures>) => client.rpc.mock.calls.filter(([m]) => m === 'chat.send').length
  const open = async (over = {}) => {
    const client = useFixtures({ 'chat.send': { kind: 'chat', id: 'c1', delivery: 'sent' }, ...over })
    resetApp({ name: 'chat', id: 'c1' })
    render(<Shell />)
    const el = await box()
    type(el, 'One')
    return { client, el }
  }

  it('sends with a mouse and keyboard, Shift+Enter does not', async () => {
    touch(false)
    const { client, el } = await open()
    expect(el).toHaveAttribute('enterkeyhint', 'send')
    expect(fireEvent.keyDown(el, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(sent(client)).toBe(0)
    expect(fireEvent.keyDown(el, { key: 'Enter' })).toBe(false)
    await waitFor(() => expect(sent(client)).toBe(1))
  })

  it('makes a new line on a touch screen; the button and Ctrl+Enter send', async () => {
    touch(true)
    const { client, el } = await open()
    expect(el).toHaveAttribute('enterkeyhint', 'enter')
    expect(fireEvent.keyDown(el, { key: 'Enter' })).toBe(true)
    expect(sent(client)).toBe(0)
    fireEvent.keyDown(el, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(sent(client)).toBe(1))
  })

  it('makes a new line where the computer is set to that', async () => {
    touch(false)
    const { client, el } = await open({ 'settings.get': { enterNewline: true } })
    await waitFor(() => expect(el).toHaveAttribute('enterkeyhint', 'enter'))
    expect(fireEvent.keyDown(el, { key: 'Enter' })).toBe(true)
    expect(sent(client)).toBe(0)
  })
})
