import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { Shell } from '../shell/Shell'
import { app, go, initialState, syncRouteFromHash } from '../state/app'
import { resetApp, useFixtures } from './helpers'

const T = { timeout: 3000 }
const native = window.matchMedia
const listeners = new Set<() => void>()
let size = { width: 0, height: 0 }

const holds = (query: string) =>
  query.split(',').some((one) =>
    [...one.matchAll(/\(([^)]*)\)/g)].every(([, rule]) => {
      const m = /^min-(width|height):\s*(\d+)px$/.exec(rule.trim())
      return !!m && size[m[1] as 'width' | 'height'] >= Number(m[2])
    })
  )

function resize(width: number, height: number) {
  size = { width, height }
  act(() => listeners.forEach((l) => l()))
}

const PHONE = [390, 844] as const
const TABLET = [820, 1180] as const
const LAPTOP = [1366, 768] as const

const nav = () => document.querySelector('nav.drawer.l')!
const panel = () => document.querySelector('aside.drawer.r')!
const scrims = () => document.querySelectorAll('.scrim.on').length
const button = (name: string) => screen.queryByRole('button', { name })

async function open(at: readonly [number, number], route: Parameters<typeof resetApp>[0] = { name: 'chat', id: 'c1' }) {
  size = { width: at[0], height: at[1] }
  useFixtures()
  resetApp(route)
  render(<Shell />)
  await screen.findByPlaceholderText('Ask me anything…', {}, T)
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '#/')
  window.matchMedia = ((query: string) => ({
    media: query,
    get matches() {
      return holds(query)
    },
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  window.matchMedia = native
  listeners.clear()
  document.documentElement.classList.remove('ios')
})

describe('the sidebar', () => {
  it.each([
    ['a tablet', TABLET],
    ['a laptop', LAPTOP],
    ['a tablet on its side with its keyboard up', [1180, 420] as const],
  ])('stays beside the conversation on %s', async (_, at) => {
    await open(at)
    expect(nav()).not.toHaveAttribute('inert')
    expect(nav()).toHaveAttribute('aria-hidden', 'false')
    expect(button('Open navigation')).toBeNull()
    expect(scrims()).toBe(0)
  })

  it.each([
    ['a phone', PHONE],
    ['a phone on its side', [932, 430] as const],
  ])('slides over the conversation on %s', async (_, at) => {
    await open(at)
    expect(nav()).toHaveAttribute('inert')
    fireEvent.click(button('Open navigation')!)
    expect(nav()).not.toHaveAttribute('inert')
    expect(scrims()).toBe(1)
    act(() => go({ name: 'chat', id: 'c2' }))
    expect(nav()).toHaveAttribute('inert')
  })

  it('stays when another page opens, and can be put away and brought back', async () => {
    await open(LAPTOP)
    act(() => go({ name: 'home' }))
    expect(nav()).not.toHaveAttribute('inert')
    fireEvent.click(nav().querySelector('.brand button')!)
    expect(nav()).toHaveAttribute('inert')
    fireEvent.click(button('Open navigation')!)
    expect(nav()).not.toHaveAttribute('inert')
    expect(scrims()).toBe(0)
  })

  it('is still put away after a reload', async () => {
    await open(LAPTOP)
    fireEvent.click(nav().querySelector('.brand button')!)
    expect(initialState().navHidden).toBe(true)
  })

  it('takes the place of the tab bar and the back arrow on an iPad', async () => {
    document.documentElement.classList.add('ios')
    await open(TABLET)
    expect(document.querySelector('.ios-tabbar')).toBeNull()
    expect(button('Back')).toBeNull()
    expect(nav()).not.toHaveAttribute('inert')
  })
})

describe('the side panel', () => {
  it('stays beside the conversation on a laptop, from one chat to the next', async () => {
    await open(LAPTOP)
    fireEvent.click(button('Open panel')!)
    expect(panel()).toHaveClass('open')
    expect(scrims()).toBe(0)
    act(() => go({ name: 'chat', id: 'c2' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(panel()).toHaveClass('open')
    fireEvent.click(button('Open panel')!)
    expect(panel()).not.toHaveClass('open')
  })

  it('is closed by its own button', async () => {
    await open(LAPTOP)
    fireEvent.click(button('Open panel')!)
    fireEvent.click(panel().querySelector('button.ib')!)
    expect(panel()).not.toHaveClass('open')
  })

  it('leaves no empty column on a page that has none', async () => {
    await open(LAPTOP)
    fireEvent.click(button('Open panel')!)
    act(() => go({ name: 'home' }))
    expect(panel()).not.toHaveClass('open')
  })

  it('slides over the conversation on a tablet', async () => {
    await open(TABLET)
    fireEvent.click(button('Open panel')!)
    expect(scrims()).toBe(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(panel()).not.toHaveClass('open')
    expect(nav()).not.toHaveAttribute('inert')
  })

  it('does not jump over the conversation when the window gets narrower', async () => {
    await open(LAPTOP)
    fireEvent.click(button('Open panel')!)
    resize(...TABLET)
    expect(panel()).not.toHaveClass('open')
    expect(scrims()).toBe(0)
    expect(app.get().drawer).toBeNull()
  })
})

describe('the start page in a browser', () => {
  it('opens on Cowork again after a reload', () => {
    history.replaceState(null, '', '#/new/cowork')
    expect(initialState().homeMode).toBe('cowork')
  })

  it('goes back to Cowork with the browser’s own button', () => {
    app.set({ homeMode: 'chat' })
    history.replaceState(null, '', '#/new/cowork')
    syncRouteFromHash()
    expect(app.get().homeMode).toBe('cowork')
  })
})
