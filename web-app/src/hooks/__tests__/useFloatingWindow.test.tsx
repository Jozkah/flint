import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useFloatingWindow } from '../useFloatingWindow'

function Floating() {
  const { rect, onMoveDown, onResizeDown, onMoveKey } = useFloatingWindow()
  return (
    <div data-testid="window" data-rect={JSON.stringify(rect)}>
      <button data-testid="move" onPointerDown={onMoveDown} onKeyDown={onMoveKey} />
      <span data-testid="w" onPointerDown={onResizeDown('w')} />
      <span data-testid="se" onPointerDown={onResizeDown('se')} />
    </div>
  )
}
const rect = () => JSON.parse(screen.getByTestId('window').dataset.rect!) as { x: number; y: number; w: number; h: number }
// jsdom has no PointerEvent, so testing-library's would come without a place.
const press = (id: string, clientX: number, clientY: number) =>
  fireEvent(screen.getByTestId(id), new MouseEvent('pointerdown', { bubbles: true, clientX, clientY }))
const pointer = (type: string, clientX: number, clientY: number) =>
  window.dispatchEvent(new MouseEvent(type, { clientX, clientY }))

describe('useFloatingWindow', () => {
  it('follows the pointer by its bar until it is let go', () => {
    render(<Floating />)
    const before = rect()
    act(() => {
      press('move', 300, 300)
      pointer('pointermove', 250, 280)
    })
    expect(rect()).toEqual({ ...before, x: before.x - 50, y: before.y - 20 })
    act(() => {
      pointer('pointerup', 250, 280)
      pointer('pointermove', 10, 10)
    })
    expect(rect()).toEqual({ ...before, x: before.x - 50, y: before.y - 20 })
  })

  // A release that lands between a move and React applying it cleared the
  // drag before the queued update read it, and crashed the whole app.
  it('survives a pointer release before the queued move is applied', () => {
    render(<Floating />)
    expect(() =>
      act(() => {
        press('move', 100, 100)
        pointer('pointermove', 60, 70)
        pointer('pointermove', 50, 60)
        pointer('pointerup', 50, 60)
      })
    ).not.toThrow()
  })

  it('resizes at an edge and keeps the one across in its place', () => {
    render(<Floating />)
    const before = rect()
    act(() => {
      press('w', 400, 0)
      pointer('pointermove', 360, 0)
      pointer('pointerup', 360, 0)
    })
    expect(rect()).toEqual({ ...before, x: before.x - 40, w: before.w + 40 })
    // Smaller than it may be: the right edge stays.
    act(() => {
      press('w', 0, 0)
      pointer('pointermove', 5000, 0)
      pointer('pointerup', 5000, 0)
    })
    expect(rect().x + rect().w).toBe(before.x + before.w)
    expect(rect().w).toBeGreaterThanOrEqual(280)
  })

  it('moves with the arrow keys, and with Shift resizes', () => {
    render(<Floating />)
    const before = rect()
    fireEvent.keyDown(screen.getByTestId('move'), { key: 'ArrowLeft' })
    fireEvent.keyDown(screen.getByTestId('move'), { key: 'ArrowUp', altKey: true })
    expect(rect()).toEqual({ ...before, x: before.x - 16, y: before.y - 1 })
    fireEvent.keyDown(screen.getByTestId('move'), { key: 'ArrowRight', shiftKey: true })
    expect(rect().w).toBe(before.w + 16)
  })

  it('stops on pointercancel, and takes its listeners along when it goes', () => {
    const view = render(<Floating />)
    act(() => {
      press('move', 100, 100)
      pointer('pointercancel', 100, 100)
    })
    const at = rect()
    act(() => void pointer('pointermove', 10, 10))
    expect(rect()).toEqual(at)
    const remove = vi.spyOn(window, 'removeEventListener')
    act(() => void press('move', 100, 100))
    view.unmount()
    expect(remove.mock.calls.some((c) => c[0] === 'pointermove')).toBe(true)
    remove.mockRestore()
  })
})
