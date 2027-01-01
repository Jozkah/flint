/**
 * The script every page in the browser pane starts with
 * (src-tauri/src/core/web_preview_links.js), as the Rust side injects it.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

const SRC = readFileSync(resolve(__dirname, '../../../../src-tauri/src/core/web_preview_links.js'), 'utf8')

/** The opener plugin's own listener, which runs in every webview of the app. */
const plugin = vi.fn((e: Event) => {
  const a = e.composedPath().find((n) => (n as Element).nodeName === 'A') as HTMLAnchorElement | undefined
  if (e.defaultPrevented || !a || (a.target !== '_blank' && !(e as MouseEvent).ctrlKey)) return
  e.preventDefault()
})

const click = (id: string, init: MouseEventInit = {}) => {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, ...init })
  document.getElementById(id)!.dispatchEvent(e)
  return e
}

beforeAll(() => {
  window.addEventListener('click', plugin)
  ;(0, eval)(SRC)
})
afterAll(() => window.removeEventListener('click', plugin))
beforeEach(() => {
  plugin.mockClear()
  document.body.innerHTML = `
    <a href="https://a.test/" target="_blank"><b id="new">new tab</b></a>
    <a id="own" href="https://a.test/" target="_blank">handled by the page</a>
    <a id="same" href="#here">same tab</a>
    <button id="button">no link</button>`
})

it('leaves a link for a new tab to the browser, which opens it', () => {
  expect(click('new').defaultPrevented).toBe(false)
  expect(click('same', { ctrlKey: true }).defaultPrevented).toBe(false)
  expect(plugin).not.toHaveBeenCalled()
})

it('keeps out of everything else', () => {
  click('same')
  click('button')
  click('new', { button: 1 })
  expect(plugin).toHaveBeenCalledTimes(3)
  // A page that does something of its own with the click still does.
  document.getElementById('own')!.addEventListener('click', (e) => e.preventDefault())
  expect(click('own').defaultPrevented).toBe(true)
})
