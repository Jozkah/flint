// What a phone or browser sends and shows for a chat, next to the desktop.
import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Shell } from '../shell/Shell'
import type { Route } from '../state/router'
import { effortStops } from '../ui/effort'
import { resetApp, useFixtures } from './helpers'
import fx from './fixtures.json'

const T = { timeout: 3000 }
const details = {
  id: 'c1', model: { id: 'q', provider: 'llamacpp', name: 'Q' }, modelMissing: false, webSearch: false,
  assistant: { id: 'jan', name: 'Flint', auto: true }, effort: null, context: null,
  speed: { last: null, average: null }, lastRequest: null, sections: [], serversOff: [], files: [], canCompact: false,
}
const settings = (on: boolean) => ({ ...fx.rpc['settings.get'], webSearch: { enabled: on, provider: 'duckduckgo' } })
const sent = { kind: 'chat', id: 'c1', delivery: 'sent' }
let client: ReturnType<typeof useFixtures>
const show = (route: Route) => {
  resetApp(route)
  render(<Shell />)
}
const params = (method: string) =>
  client.rpc.mock.calls.filter(([m]) => m === method).map(([, p]) => p as Record<string, unknown>)
const openPlus = () => fireEvent.click(screen.getByRole('button', { name: 'Add and options' }))
const start = async () => {
  fireEvent.click(await screen.findByText('Explain this error message', {}, T))
  fireEvent.click(screen.getByRole('button', { name: 'Send Message' }))
  await waitFor(() => expect(params('chat.send')).toHaveLength(1), T)
}

beforeEach(() => {
  client = useFixtures({ 'settings.get': settings(false), 'chat.details': details, 'chat.send': sent, 'settings.set': { ok: true } })
})

describe('a new chat', () => {
  it('leaves web search and reasoning as the computer has them', async () => {
    show({ name: 'home' })
    await start()
    expect(params('chat.send')[0]).not.toHaveProperty('webSearch')
    expect(params('chat.send')[0]).not.toHaveProperty('reasoning')
  })

  it('shows the computer’s web search setting, and sends the choice made for this chat', async () => {
    show({ name: 'home' })
    await screen.findByText('Explain this error message', {}, T)
    openPlus()
    const row = await screen.findByTestId('plus-web', {}, T)
    await waitFor(() => expect(row).toHaveAttribute('aria-pressed', 'false'), T)
    fireEvent.click(row)
    expect(screen.getByTestId('plus-web')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(document.querySelector('.scrim')!)
    await start()
    expect(params('chat.send')[0]).toMatchObject({ webSearch: true })
    expect(params('settings.set')).toEqual([])
  })
})

describe('an open conversation', () => {
  it.each([['chat', 'c1'], ['cowork', 'w1']] as const)('switches web search for this %s only', async (name, id) => {
    show({ name, id })
    await screen.findByRole('button', { name: 'Add and options' }, T)
    openPlus()
    const row = await screen.findByTestId('plus-web', {}, T)
    fireEvent.click(row)
    await waitFor(() => expect(params('settings.set')).toEqual([{ scope: name, id, webSearch: true }]), T)
  })

  it('says why a reply failed, under your own message', async () => {
    client = useFixtures({
      'chat.details': details,
      'thread.messages': { c1: { messages: [{ id: 'u', role: 'user', text: 'Hello', createdAt: 1, notes: [{ kind: 'error', text: 'The reply failed: no key' }] }], start: 0, total: 1 } },
    })
    show({ name: 'chat', id: 'c1' })
    expect(await screen.findByText('The reply failed: no key', {}, T)).toBeInTheDocument()
  })
})

describe('the effort shown', () => {
  it('names no level when none is known', () => {
    expect(effortStops({ levels: ['low', 'medium', 'high'], recommended: null, canDisable: false, value: null, overridden: false }).shown).toBeNull()
  })
})
