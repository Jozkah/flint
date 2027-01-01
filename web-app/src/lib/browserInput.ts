/**
 * What the user does on the picture of the agent's browser, on its way there
 * (`browser/takeover.rs`). `x` and `y` are fractions of the picture.
 */
export type BrowserInput =
  | { type: 'move'; x: number; y: number; buttons: number; mods: number }
  | { type: 'down' | 'up'; x: number; y: number; button: number; clicks: number; mods: number }
  | { type: 'wheel'; x: number; y: number; dx: number; dy: number; mods: number }
  | {
      type: 'keyDown'
      key: string
      code: string
      vk: number
      text?: string
      repeat?: boolean
      mods: number
    }
  | { type: 'keyUp'; key: string; code: string; vk: number; mods: number }
  | { type: 'text'; text: string }

/** Alt 1, Ctrl 2, Meta 4, Shift 8, as DevTools counts them. */
export const modifiers = (e: {
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
}): number =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

/**
 * Where on the page a pointer is, as fractions of it. The picture is fitted into
 * its box from the top, so there can be a margin beside it (`aspect`: its width
 * over its height; 0 while there is no picture, which then fills the box).
 */
export function pointOnPicture(
  box: { left: number; top: number; width: number; height: number },
  aspect: number,
  e: { clientX: number; clientY: number }
): { x: number; y: number } {
  const width = aspect > 0 ? Math.min(box.width, box.height * aspect) : box.width
  const height = aspect > 0 ? width / aspect : box.height
  const part = (at: number, size: number) => (size > 0 ? Math.min(1, Math.max(0, at / size)) : 0)
  return {
    x: part(e.clientX - box.left - (box.width - width) / 2, width),
    y: part(e.clientY - box.top, height),
  }
}

/** `next` together with the event before it, when that says the same. */
function merged(last: BrowserInput | undefined, next: BrowserInput): BrowserInput | null {
  if (last?.type === 'move' && next.type === 'move' && last.buttons === next.buttons) return next
  if (last?.type === 'wheel' && next.type === 'wheel' && last.mods === next.mods) {
    return { ...next, dx: last.dx + next.dx, dy: last.dy + next.dy }
  }
  return null
}

/**
 * Sends what the user does one batch after the other, so a click never
 * overtakes the text typed before it. While a batch is on its way the pointer's
 * steps are kept as one, so a slow browser is not flooded.
 *
 * What is refused is dropped with everything that waits behind it: it was meant
 * for a page the user no longer has control of.
 */
export function createInputQueue(
  send: (events: BrowserInput[]) => Promise<unknown>,
  onRefused: (why: unknown) => void = () => {}
) {
  let waiting: BrowserInput[] = []
  let sending = false
  const flush = async () => {
    if (sending) return
    sending = true
    while (waiting.length > 0) {
      const batch = waiting
      waiting = []
      try {
        await send(batch)
      } catch (why) {
        waiting = []
        onRefused(why)
      }
    }
    sending = false
  }
  return {
    push(event: BrowserInput) {
      const both = merged(waiting.at(-1), event)
      if (both) waiting[waiting.length - 1] = both
      else waiting.push(event)
      void flush()
    },
  }
}
