/**
 * An imitation of the Gemini API that guards its call signatures as Gemini 3
 * and newer do. Each function call it makes is signed, and a request is refused
 * in the API's own words unless the first call of every step since the user
 * last spoke comes back with a signature it knows.
 */

export type Part = {
  text?: string
  thought?: boolean
  functionCall?: { name: string; args?: unknown }
  functionResponse?: { name: string }
  thoughtSignature?: string
}

export type Sent = {
  contents: { role: string; parts: Part[] }[]
  tools?: { functionDeclarations: { name: string; parameters?: unknown }[] }[]
}

/** The stand-in Google documents for a call that Gemini did not make. */
const STAND_INS = ['skip_thought_signature_validator', 'context_engineering_is_the_way_to_go']

export const says = (text: string): Part => ({ text })
export const calls = (name: string, args: unknown = { q: 'x' }): Part => ({
  functionCall: { name, args },
})
/** A reply that ends for another reason than being done. */
export const endsIn = (finishReason: string, ...parts: Part[]): Part[] =>
  Object.assign(parts, { finishReason })

const refusal = (message: string) =>
  new Response(
    JSON.stringify({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } }),
    { status: 400, headers: { 'content-type': 'application/json' } }
  )

/** `rule` is what else it refuses over. */
export function geminiServer(replies: Part[][], rule?: (sent: Sent) => string | undefined) {
  const sent: Sent[] = []
  const refused: string[] = []
  const signed = new Set<string>()

  const complaint = ({ contents }: Sent): string | undefined => {
    const empty = contents.findIndex(({ parts }) => !parts.some((p) => !p.thought))
    if (empty >= 0) {
      return `* GenerateContentRequest.contents[${empty}].parts: contents.parts must not be empty.`
    }
    const turn = contents
      .map(({ role, parts }) => role === 'user' && parts.some((p) => !p.functionResponse))
      .lastIndexOf(true)
    for (let at = turn + 1; at < contents.length; at++) {
      const call = contents[at].parts.find((p) => p.functionCall)
      if (!call) continue
      if (!call.thoughtSignature) {
        return `Function call \`${call.functionCall!.name}\` in the \`${at + 1}.\` content block is missing a \`thought_signature\`.`
      }
      if (!signed.has(call.thoughtSignature) && !STAND_INS.includes(call.thoughtSignature)) {
        return 'Corrupted thought signature.'
      }
    }
    return undefined
  }

  const fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent
    const answered = sent.length - refused.length
    sent.push(body)
    const complains = complaint(body) ?? rule?.(body)
    if (complains) {
      refused.push(complains)
      return refusal(complains)
    }
    const reply = replies[Math.min(answered, replies.length - 1)]
    const { finishReason = 'STOP' } = reply as { finishReason?: string }
    // Of calls made together only the first is signed.
    const parts = reply.map((part, i, all) => {
      if (!part.functionCall || all.slice(0, i).some((p) => p.functionCall)) return part
      const thoughtSignature = `sig-${signed.size + 1}`
      signed.add(thoughtSignature)
      return { ...part, thoughtSignature }
    })
    const events = [
      ...parts.map((part) => ({ candidates: [{ content: { role: 'model', parts: [part] } }] })),
      {
        candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as unknown as typeof globalThis.fetch

  return { fetch, sent, refused }
}

/** The signatures a request brought back, call by call. */
export const signaturesIn = ({ contents }: Sent) =>
  contents.flatMap(({ parts }) =>
    parts.filter((p) => p.functionCall).map((p) => p.thoughtSignature)
  )
