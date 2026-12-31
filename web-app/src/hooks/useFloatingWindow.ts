import { useCallback, useEffect, useRef, useState } from 'react'
import { clampPipRect, type PipRect } from '@/lib/webPreview'

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const MIN_W = 320
const MIN_H = 260

const vp = () => ({ w: window.innerWidth, h: window.innerHeight })

const initialRect = (): PipRect => {
  const v = vp()
  const w = Math.min(520, v.w - 32)
  const h = Math.min(440, v.h - 32)
  return { x: v.w - w - 16, y: v.h - h - 16, w, h }
}

/**
 * Where a window floats over the app. It is moved by its bar and resized at its
 * edges, with the pointer or the arrow keys, and never leaves the viewport. The
 * place is kept for as long as the caller is mounted.
 */
export function useFloatingWindow() {
  const [rect, setRect] = useState<PipRect>(initialRect)
  const now = useRef(rect)
  now.current = rect
  // Tears down the drag or resize in flight, if any (unmount, pointercancel).
  const stopGesture = useRef<(() => void) | null>(null)

  useEffect(() => () => stopGesture.current?.(), [])

  useEffect(() => {
    const onResize = () => setRect((r) => clampPipRect(r, vp(), MIN_W, MIN_H))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  /** Follow the pointer from here until it is let go. */
  const follow = useCallback(
    (e: React.PointerEvent, to: (start: PipRect, dx: number, dy: number) => PipRect) => {
      e.preventDefault()
      e.stopPropagation()
      stopGesture.current?.()
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId)
      } catch {
        // Capture is a nicety; the window listeners below track the gesture.
      }
      const start = now.current
      const from = { x: e.clientX, y: e.clientY }
      const move = (ev: PointerEvent) =>
        setRect(clampPipRect(to(start, ev.clientX - from.x, ev.clientY - from.y), vp(), MIN_W, MIN_H))
      const stop = () => {
        stopGesture.current = null
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
      }
      stopGesture.current = stop
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    },
    []
  )

  const onMoveDown = useCallback(
    (e: React.PointerEvent) => follow(e, (r, dx, dy) => ({ ...r, x: r.x + dx, y: r.y + dy })),
    [follow]
  )

  const onResizeDown = useCallback(
    (edge: ResizeEdge) => (e: React.PointerEvent) =>
      follow(e, (r, dx, dy) => {
        const v = vp()
        const w = edge.includes('e') ? r.w + dx : edge.includes('w') ? r.w - dx : r.w
        const h = edge.includes('s') ? r.h + dy : edge.includes('n') ? r.h - dy : r.h
        // The edge across stays where it is, at the smallest and largest size too.
        const x = edge.includes('w') ? r.x + r.w - Math.max(MIN_W, Math.min(w, v.w)) : r.x
        const y = edge.includes('n') ? r.y + r.h - Math.max(MIN_H, Math.min(h, v.h)) : r.y
        return { x, y, w, h }
      }),
    [follow]
  )

  /** Arrow keys move the window; with Shift they resize it, with Alt by a pixel. */
  const onMoveKey = useCallback((e: React.KeyboardEvent) => {
    const step = e.altKey ? 1 : 16
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
    if (!dx && !dy) return
    e.preventDefault()
    setRect((r) =>
      clampPipRect(
        e.shiftKey ? { ...r, w: r.w + dx, h: r.h + dy } : { ...r, x: r.x + dx, y: r.y + dy },
        vp(),
        MIN_W,
        MIN_H
      )
    )
  }, [])

  return { rect, onMoveDown, onResizeDown, onMoveKey }
}
