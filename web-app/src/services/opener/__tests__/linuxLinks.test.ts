import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { invoke } from '@tauri-apps/api/core'
import { openClickedLinksOnLinux } from '../linuxLinks'

describe('openClickedLinksOnLinux', () => {
  // Stands in for the opener plugin, which listens on window.
  const plugin = vi.fn((event: Event) => event.defaultPrevented)
  let stop: () => void

  beforeEach(() => {
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined)
    plugin.mockClear()
    window.addEventListener('click', plugin)
    stop = openClickedLinksOnLinux()
  })
  afterEach(() => {
    stop()
    window.removeEventListener('click', plugin)
    document.body.replaceChildren()
  })

  const click = (html: string, init: MouseEventInit = {}) => {
    document.body.innerHTML = html
    document.body
      .querySelector('[data-hit]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, ...init }))
  }

  it('opens an external link through the app and leaves the plugin nothing to do', () => {
    click('<a href="https://a.example/x?y=1" target="_blank"><b data-hit>x</b></a>')
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_external_url', { url: 'https://a.example/x?y=1' })
    expect(plugin).toHaveReturnedWith(true)
  })

  it('takes a ctrl-clicked link too', () => {
    click('<a data-hit href="mailto:a@b.example">x</a>', { ctrlKey: true })
    expect(invoke).toHaveBeenCalledExactlyOnceWith('open_external_url', { url: 'mailto:a@b.example' })
  })

  it.each([
    ['an in-app link', '<a data-hit href="/settings">x</a>', {}],
    ['another scheme', '<a data-hit href="file:///etc/passwd" target="_blank">x</a>', {}],
    ['a middle click', '<a data-hit href="https://a.example" target="_blank">x</a>', { button: 1 }],
    ['no link', '<button data-hit>x</button>', {}],
  ])('ignores %s', (_, html, init) => {
    document.body.addEventListener('click', (e) => (e.target as Element).closest('a[href="/settings"]') && e.preventDefault(), { once: true })
    click(html, init)
    expect(invoke).not.toHaveBeenCalled()
  })
})
