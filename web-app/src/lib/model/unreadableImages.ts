import { isContextLengthError } from '@/lib/compaction'
import { imageStandIn, isImageInputRejection } from './imageRejection'

/**
 * A picture the server cannot read: a damaged file, or a format it does not know. It
 * stays in the thread and goes out with every turn, so one of them had each later turn
 * refused. A model that takes no pictures at all is a matter of `imageRejection`.
 */
const STAND_IN = "(image omitted: the model's server could not read it; the file may be damaged)"

/** Does this upstream error say that a picture could not be read? */
export function isImageUnreadable(message: string): boolean {
  return (
    /\b(image|mime type)/i.test(message) &&
    /\bdecod(e|ed|ing)\b|could not (process|read)|(cannot|can't|unable to|failed to) (identify|read|process|load|open)|not (a )?valid|invalid|corrupt|damaged|malformed|truncated|unsupported|\bimage\b[^.]{0,40}\bexceeds?\b/i.test(
      message
    ) &&
    !/<html/i.test(message) &&
    !isContextLengthError(message) &&
    !isImageInputRejection(message)
  )
}

/** The answers that are about what was sent, and not about who sent it or how often. */
export const isAboutTheRequest = (status: number): boolean => [400, 413, 415, 422].includes(status)

/** What tells one picture from another without going through all of it. */
function keyOf(part: unknown): string {
  // The mark for the prompt cache moves on with the newest message.
  const picture = { ...(part as Record<string, unknown>) }
  delete picture.cache_control
  const text = JSON.stringify(picture)
  const at = (share: number) => text.slice(Math.floor(text.length * share)).slice(0, 48)
  return [text.length, at(0.25), at(0.5), at(0.75), text.slice(-96)].join(':')
}

/** By address and model: what one cannot read, another may. */
const unreadable = new Map<string, Set<string>>()
const placeOf = (url: string, body: Record<string, unknown>): string => `${url}|${String(body.model ?? '')}`

/** Puts a note in the place of the pictures `which` names; returns the keys of those. */
function leaveOut(node: unknown, which: (key: string) => boolean, gone: Set<string>): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const standIn = imageStandIn(node[i], STAND_IN)
      const key = standIn && keyOf(node[i])
      if (key && which(key)) {
        node[i] = standIn
        gone.add(key)
      } else if (!key) leaveOut(node[i], which, gone)
    }
    return
  }
  for (const value of Object.values(node)) leaveOut(value, which, gone)
  // Text alone goes back to a plain string: not each server takes parts from a tool.
  const message = node as { role?: unknown; content?: unknown }
  const parts = message.content as Array<{ type?: unknown; text?: unknown }>
  if (message.role !== 'tool' || gone.size === 0 || !Array.isArray(parts)) return
  if (parts.every((part) => part?.type === 'text' && typeof part.text === 'string')) {
    message.content = parts.map((part) => part.text).join(' ')
  }
}

/** Leaves out of `body` what the server at `url` has refused before. */
export function leaveOutUnreadable(url: string, body: Record<string, unknown>): void {
  const known = unreadable.get(placeOf(url, body))
  if (known) leaveOut(body, (key) => known.has(key), new Set())
}

const isOfTheModel = (m: { role?: unknown; type?: unknown } | undefined): boolean =>
  m?.role === 'assistant' || m?.role === 'model' || m?.type === 'function_call'

/** The pictures that came with the last step: the request before them was answered. */
function newest(body: Record<string, unknown>): Set<string> {
  const keys = new Set<string>()
  for (const list of [body.messages, body.contents, body.input]) {
    if (!Array.isArray(list)) continue
    let from = list.length
    while (from > 0 && !isOfTheModel(list[from - 1])) from--
    leaveOut(structuredClone(list.slice(from)), () => true, keys)
  }
  return keys
}

/**
 * Sends `sent` again without the picture the refusal is about, and remembers that one.
 * Which it is shows by trying: each of the newest alone, then all of the last step, then
 * those before it, then all. Null where there is none, or where it was not about them.
 */
export async function withoutUnreadable(
  url: string,
  sent: string,
  send: (body: string) => Promise<Response>
): Promise<Response | null> {
  const latest = newest(JSON.parse(sent))
  const plans: Array<(key: string) => boolean> = [
    ...[...latest].reverse().slice(0, 4).map((one) => (key: string) => key === one),
    (key) => latest.has(key),
    (key) => !latest.has(key),
    () => true,
  ]
  const tried = new Set([''])
  for (const which of plans) {
    const body = JSON.parse(sent) as Record<string, unknown>
    const gone = new Set<string>()
    leaveOut(body, which, gone)
    const plan = [...gone].sort().join()
    if (tried.has(plan)) continue
    tried.add(plan)
    const answer = await send(JSON.stringify(body))
    if (answer.ok) {
      const place = placeOf(url, body)
      unreadable.set(place, new Set([...(unreadable.get(place) ?? []), ...gone]))
      return answer
    }
    // Too many requests, or a server that is down, says nothing of pictures.
    if (!isAboutTheRequest(answer.status)) return null
  }
  return null
}

/** For tests. */
export const forgetUnreadable = (): void => unreadable.clear()
