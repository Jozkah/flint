// The end of a run is noted, except for the conversation on the screen.
import { beforeEach, describe, expect, it } from 'vitest'
import { app, handleEvent } from '../state/app'
import { useFixtures } from './helpers'

const KINDS = ['chat', 'cowork', 'room'] as const

beforeEach(() => {
  useFixtures({})
})

describe('the end of a run', () => {
  it.each(KINDS)('is not noted for the %s being looked at', (kind) => {
    app.set({ notices: [], push: null, route: { name: kind, id: 'x1' } })
    handleEvent({ type: 'run.finished', kind, id: 'x1' })
    expect(app.get().notices).toEqual([])
    expect(app.get().push).toBeNull()
  })

  it.each(KINDS)('is noted for another %s', (kind) => {
    app.set({ notices: [], push: null, route: { name: kind, id: 'x1' } })
    handleEvent({ type: 'run.finished', kind, id: 'x2' })
    expect(app.get().notices.map((n) => n.route)).toEqual([{ name: kind, id: 'x2' }])
  })
})
