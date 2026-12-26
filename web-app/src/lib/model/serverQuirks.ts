/**
 * What a server turns out to want of a request.
 *
 * Servers that speak the same protocol accept different requests, and which
 * ones shows only when one is refused. A quirk changes the request the way the
 * refusal asks, so it is answered after all, and remembers the server until the
 * app is closed, so the next request is right from the start.
 */

import { refusesItsReply } from '@/lib/runRetry'

export type Json = Record<string, unknown>

export type Quirk = {
  /** The body as this server is known to take it. The same object when nothing changes. */
  fit(body: Json): Json
  /** Reads a refusal of `sent`. True when it taught something new. */
  learn(refusal: string, sent: Json): boolean
  /** Reads what a server says of a reply it could not read, too. */
  readsReplies?: boolean
  /**
   * The request is over: time to tell the user what was learned, once. Where
   * the server objected to the last word, what was learned was no help.
   */
  settled?(answered: boolean): void
}

const known = new Map<string, unknown>()

/** Test seam: as if the app had just been started. */
export function forgetQuirks(): void {
  known.clear()
}

/** What is known about one matter at one server. */
export function memoryOf<T>(matter: string, baseUrl: string | undefined, modelId: string) {
  const key = JSON.stringify([matter, baseUrl?.trim().replace(/\/+$/, ''), modelId])
  return {
    get: () => known.get(key) as T | undefined,
    set: (value: T) => void known.set(key, value),
  }
}

/** Not about the request itself: the key, the account, the load. */
const NOT_THE_REQUEST = new Set([401, 402, 403, 407, 408, 409, 425, 429, 503, 504, 529])

/** Whether the server has nothing against the request itself. */
const takes = ({ status }: Response) => status < 400 || NOT_THE_REQUEST.has(status)

/** Each round follows a refusal that taught something; tools are refused one at a time. */
const MAX_ROUNDS = 20

/**
 * Sends each request the way the quirks know the server wants it. One it still
 * refuses is sent again as often as the refusal teaches one of them something.
 *
 * Belongs under everything else that touches the body: what a refusal is about
 * is what was really sent.
 */
export function withQuirks(
  base: typeof globalThis.fetch,
  quirks: Quirk[]
): typeof globalThis.fetch {
  const fitted = (body: Json) => quirks.reduce((sent, quirk) => quirk.fit(sent), body)
  return async (input, init) => {
    let body: Json
    try {
      body = JSON.parse(init?.body as string) as Json
    } catch {
      return base(input, init)
    }
    const send = (sent: Json) =>
      base(input, sent === body ? init : { ...init, body: JSON.stringify(sent) })

    let sent = fitted(body)
    let response = await send(sent)
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (takes(response)) break
      const refusal = await response
        .clone()
        .text()
        .catch(() => '')
      // Of what the model wrote, and quotes, there is nothing to learn about a request.
      const readers = refusesItsReply(refusal) ? quirks.filter((q) => q.readsReplies) : quirks
      // Every quirk reads it: one refusal can name more than one thing.
      const learned = readers.filter((quirk) => quirk.learn(refusal, sent)).length > 0
      if (!learned) break
      const next = fitted(body)
      if (JSON.stringify(next) === JSON.stringify(sent)) break
      sent = next
      response = await send(sent)
    }
    quirks.forEach((quirk) => quirk.settled?.(takes(response)))
    return response
  }
}
