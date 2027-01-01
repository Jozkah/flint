import { describe, it, expect, beforeEach } from 'vitest'
import { MAX_PREVIEW_TABS, useWebPreview } from '../useWebPreview'

const store = () => useWebPreview.getState()
const urls = () => store().tabs.map((t) => t.history[t.index])

describe('useWebPreview', () => {
  beforeEach(() => {
    store().close()
    store().setSurface('side')
  })

  it('openUrl opens on the side and records history', () => {
    store().openUrl('https://a.com')
    expect(store().open).toBe(true)
    expect(store().surface).toBe('side')
    expect(store().url()).toBe('https://a.com')
    expect(store().canGoBack()).toBe(false)
    expect(store().tabs).toHaveLength(1)
  })

  it('ignores non-http urls', () => {
    store().openUrl('file:///x')
    expect(store().open).toBe(false)
    store().openUrl('https://a.com')
    store().navigate('javascript:alert(1)')
    expect(store().url()).toBe('https://a.com')
  })

  it('navigate pushes and back/forward move through history', () => {
    store().openUrl('https://a.com')
    store().navigate('https://b.com')
    expect(store().url()).toBe('https://b.com')
    expect(store().canGoBack()).toBe(true)
    store().back()
    expect(store().url()).toBe('https://a.com')
    expect(store().canGoForward()).toBe(true)
    store().forward()
    expect(store().url()).toBe('https://b.com')
  })

  it('navigate after back truncates the forward tail', () => {
    store().openUrl('https://a.com')
    store().navigate('https://b.com')
    store().back()
    store().navigate('https://c.com')
    expect(store().url()).toBe('https://c.com')
    expect(store().canGoForward()).toBe(false)
  })

  it('a link opened while the pane is open goes to the tab in front, where back leads to the page before', () => {
    store().openUrl('https://a.com')
    store().openUrl('https://b.com')
    expect(store().tabs).toHaveLength(1)
    store().back()
    expect(store().url()).toBe('https://a.com')
  })

  it('the same link clicked again only brings the pane back', () => {
    store().openUrl('https://a.com')
    store().openUrl('https://a.com')
    expect(store().tabs[0].history).toEqual(['https://a.com'])
  })

  it('a page that was still loading when the user went back is not waited for', () => {
    store().openUrl('https://a.com')
    store().openUrl('https://b.com')
    store().setLoading(true)
    store().back()
    expect(store().tabs[0].loading).toBe(false)
  })

  it('a tab can be opened behind the one in front', () => {
    store().openUrl('https://a.com')
    expect(store().openTab('https://b.com', true)).toBe(true)
    expect(urls()).toEqual(['https://a.com', 'https://b.com'])
    expect(store().url()).toBe('https://a.com')
  })

  it('a new tab is blank and in front, and keeps its own history', () => {
    store().openUrl('https://a.com')
    expect(store().openTab()).toBe(true)
    expect(store().url()).toBe('')
    expect(store().canGoBack()).toBe(false)
    store().navigate('https://b.com')
    expect(store().canGoBack()).toBe(true)
    const [a, b] = store().tabs
    store().selectTab(a.id)
    expect(store().url()).toBe('https://a.com')
    expect(store().canGoBack()).toBe(false)
    store().selectTab(b.id)
    // Back from the first page leads to the start page.
    store().back()
    expect(store().url()).toBe('')
    expect(store().canGoForward()).toBe(true)
  })

  it('what a tab in the background reports stays with that tab', () => {
    store().openUrl('https://a.com')
    const a = store().activeId!
    store().openTab('https://b.com')
    store().setTitle('A page', a)
    store().replaceUrl('https://a.com/home', a)
    store().setLoading(true, a)
    expect(store().url()).toBe('https://b.com')
    expect(store().tabs[0]).toMatchObject({ title: 'A page', loading: true })
    expect(urls()).toEqual(['https://a.com/home', 'https://b.com'])
  })

  it('closing the tab in front brings the one beside it there, and closing the last closes the pane', () => {
    store().openUrl('https://a.com')
    store().openTab('https://b.com')
    store().openTab('https://c.com')
    const [a, b, c] = store().tabs.map((t) => t.id)
    store().selectTab(b)
    store().closeTab(b)
    expect(store().activeId).toBe(c)
    store().closeTab(c)
    expect(store().activeId).toBe(a)
    store().closeTab('nobody')
    expect(store().open).toBe(true)
    store().closeTab(a)
    expect(store().open).toBe(false)
    expect(store().tabs).toEqual([])
  })

  it('keeps no more tabs than there may be', () => {
    store().openUrl('https://a.com')
    for (let i = 1; i < MAX_PREVIEW_TABS; i++) expect(store().openTab()).toBe(true)
    expect(store().openTab()).toBe(false)
    expect(store().tabs).toHaveLength(MAX_PREVIEW_TABS)
  })

  it('opens a page of Flint in the tab the backend named, made when it is not there', () => {
    store().openUrl('https://mine.com')
    store().openForFlint('https://a.com', 'a1')
    expect(store().tabs).toHaveLength(2)
    expect(store().activeId).toBe('a1')
    expect(store().tabs[1]).toMatchObject({ byFlint: true })
    expect(store().tabs[0]).toMatchObject({ byFlint: false })
    // The same tab goes on; a page it already shows adds nothing.
    store().openForFlint('https://a.com', 'a1')
    expect(store().tabs[1].history).toEqual(['https://a.com'])
    store().openForFlint('https://b.com', 'a1')
    expect(store().tabs[1].history).toEqual(['https://a.com', 'https://b.com'])
  })

  it('a page the user goes to is theirs, until they hand the tab to Flint', () => {
    store().openForFlint('https://a.com', 'a1')
    store().navigate('https://bank.com')
    expect(store().tabs[0].byFlint).toBe(false)
    store().giveToFlint()
    expect(store().tabs[0].byFlint).toBe(true)
  })

  it('a tab whose view failed is built anew on its page', () => {
    store().openForFlint('https://a.com', 'a1')
    const before = store().tabs[0].epoch
    store().rebuildTab('a1')
    expect(store().tabs[0]).toMatchObject({ epoch: before + 1, history: ['https://a.com'] })
  })

  it('setSurface and enlarging change nothing about the pages', () => {
    store().openUrl('https://a.com')
    store().setSurface('pip')
    store().setEnlarged(true)
    expect(store().surface).toBe('pip')
    expect(store().url()).toBe('https://a.com')
  })

  it('close forgets the tabs and the large view but keeps the surface', () => {
    store().openUrl('https://a.com')
    store().setSurface('pip')
    store().setEnlarged(true)
    store().close()
    expect(store()).toMatchObject({ open: false, surface: 'pip', enlarged: false, tabs: [], activeId: null })
    expect(store().url()).toBe('')
  })
})
