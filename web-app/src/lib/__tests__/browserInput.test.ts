import { describe, expect, it, vi } from 'vitest'
import { createInputQueue, modifiers, pointOnPicture, type BrowserInput } from '../browserInput'

const move = (x: number, buttons = 0): BrowserInput => ({ type: 'move', x, y: 0, buttons, mods: 0 })
const down: BrowserInput = { type: 'down', x: 0.5, y: 0.5, button: 0, clicks: 1, mods: 0 }
const text = (t: string): BrowserInput => ({ type: 'text', text: t })

describe('createInputQueue', () => {
  it('sends one batch at a time, in order, with nothing lost', async () => {
    const sent: BrowserInput[][] = []
    let answer: () => void = () => {}
    const queue = createInputQueue((events) => {
      sent.push(events)
      return new Promise<void>((r) => (answer = r))
    })
    queue.push(text('a'))
    queue.push(text('b'))
    queue.push(down)
    await Promise.resolve()
    expect(sent).toEqual([[text('a')]])
    answer()
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toEqual([text('b'), down])
  })

  it('keeps only where the pointer ended up, and adds wheel turns together', async () => {
    const sent: BrowserInput[][] = []
    let answer: () => void = () => {}
    const queue = createInputQueue((events) => {
      sent.push(events)
      return new Promise<void>((r) => (answer = r))
    })
    queue.push(text('first'))
    queue.push(move(0.1))
    queue.push(move(0.2))
    queue.push(down)
    queue.push(move(0.3, 1))
    queue.push(move(0.4, 1))
    queue.push({ type: 'wheel', x: 0.4, y: 0, dx: 0, dy: 100, mods: 0 })
    queue.push({ type: 'wheel', x: 0.4, y: 0, dx: 5, dy: 50, mods: 0 })
    answer()
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toEqual([
      move(0.2),
      down,
      move(0.4, 1),
      { type: 'wheel', x: 0.4, y: 0, dx: 5, dy: 150, mods: 0 },
    ])
  })

  it('drops what is waiting once the browser refuses, and goes on afterwards', async () => {
    const send = vi.fn().mockRejectedValueOnce({ code: 'notInControl' }).mockResolvedValue(undefined)
    const refused = vi.fn()
    const queue = createInputQueue(send, refused)
    queue.push(text('a'))
    queue.push(text('b'))
    await vi.waitFor(() => expect(refused).toHaveBeenCalledWith({ code: 'notInControl' }))
    expect(send).toHaveBeenCalledTimes(1)
    queue.push(text('c'))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send).toHaveBeenLastCalledWith([text('c')])
  })
})

describe('pointOnPicture', () => {
  const box = { left: 100, top: 50, width: 400, height: 200 }
  it('is a fraction of the picture, which can be narrower or lower than its box', () => {
    expect(pointOnPicture(box, 2, { clientX: 300, clientY: 150 })).toEqual({ x: 0.5, y: 0.5 })
    // Wide box: the picture stands in the middle, 200 wide.
    expect(pointOnPicture(box, 1, { clientX: 200, clientY: 250 })).toEqual({ x: 0, y: 1 })
    expect(pointOnPicture(box, 1, { clientX: 350, clientY: 50 })).toEqual({ x: 0.75, y: 0 })
    // High box: it lies at the top, 100 high.
    expect(pointOnPicture(box, 4, { clientX: 300, clientY: 100 })).toEqual({ x: 0.5, y: 0.5 })
  })

  it('stays on the picture when the pointer leaves it', () => {
    expect(pointOnPicture(box, 2, { clientX: 0, clientY: 9999 })).toEqual({ x: 0, y: 1 })
    expect(pointOnPicture({ ...box, width: 0, height: 0 }, 0, { clientX: 1, clientY: 1 })).toEqual({ x: 0, y: 0 })
  })
})

describe('modifiers', () => {
  const keys = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }
  it('adds up as DevTools counts them', () => {
    expect(modifiers({ ...keys })).toBe(0)
    expect(modifiers({ ...keys, altKey: true, shiftKey: true })).toBe(9)
    expect(modifiers({ ...keys, ctrlKey: true, metaKey: true })).toBe(6)
  })
})
