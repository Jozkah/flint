import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import { isMarkerRow, runGoesOnBelow } from '@/lib/transcriptRows'

const row = (role: string, part: object, metadata?: object) =>
  ({ id: 'x', role, parts: [part], metadata }) as unknown as UIMessage
const tool = row('assistant', { type: 'tool-write', state: 'output-available' })
const reply = row('assistant', { type: 'text', text: 'Done.' })
const folded = row('assistant', { type: 'data-compaction', data: {} })
const stopped = row('assistant', { type: 'data-session-stop', data: {} })
const steer = row('user', { type: 'text', text: 'use pnpm' }, { steered: true })
const question = row('user', { type: 'text', text: 'and now?' })

describe('isMarkerRow', () => {
  it('knows a divider from a reply', () => {
    expect(isMarkerRow(folded)).toBe(true)
    expect(isMarkerRow(stopped)).toBe(true)
    expect(isMarkerRow(reply)).toBe(false)
    expect(isMarkerRow(row('assistant', {}))).toBe(false)
    expect(isMarkerRow({ ...reply, parts: [] })).toBe(false)
  })
})

describe('runGoesOnBelow', () => {
  it('follows a run past a compaction and past a message it was steered with', () => {
    expect(runGoesOnBelow([tool, folded, reply], 0, false)).toBe(true)
    expect(runGoesOnBelow([tool, steer, reply], 0, false)).toBe(true)
    expect(runGoesOnBelow([tool, folded, steer, folded, reply], 0, false)).toBe(true)
  })

  it('counts a run that has yet to write below it, while it runs', () => {
    expect(runGoesOnBelow([tool, folded], 0, true)).toBe(true)
    expect(runGoesOnBelow([tool, steer], 0, true)).toBe(true)
    expect(runGoesOnBelow([tool, folded], 0, false)).toBe(false)
    expect(runGoesOnBelow([tool, steer], 0, false)).toBe(false)
  })

  it('ends a run at the next question and at its own last row', () => {
    expect(runGoesOnBelow([tool, question, reply], 0, true)).toBe(false)
    expect(runGoesOnBelow([tool, folded, question], 0, true)).toBe(false)
    expect(runGoesOnBelow([question, tool], 1, true)).toBe(false)
    // Two replies with nothing between them: two runs.
    expect(runGoesOnBelow([tool, reply], 0, true)).toBe(false)
  })

  it('says nothing about the user\'s own messages', () => {
    expect(runGoesOnBelow([question, folded, reply], 0, true)).toBe(false)
  })
})
