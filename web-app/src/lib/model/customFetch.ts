/**
 * The fetch wrapper every provider model uses: builds the request body,
 * tags the dispatch identity, tracks reachability and cleans or retries
 * upstream errors.
 */
import {
  originOf,
  useProviderReachability,
} from '@/hooks/useProviderReachability'
import {
  filterDefaultSseEvents,
  sanitizeOpenAiToolCallSseEvents,
} from '@/lib/sseEventTypeFilter'
import { refusesItsReply, wordsOf } from '@/lib/runRetry'
import { callsIn } from './callIds'
import { wholeWhenItSaysSo } from './wholeReplies'
import { notifySamplingStripped } from './refusedSettings'
import {
  cleanUpstreamErrorMessage,
  describeTransportFailure,
  isSamplingParamRejection,
  LLAMACPP_CRASH_MESSAGE,
  requestUrlOf,
  withTransportDetail,
} from './transportErrors'
import {
  imagesAllowed,
  isImageInputRejection,
  stripImagePartsInBody,
} from './imageRejection'
import {
  isAboutTheRequest,
  isImageUnreadable,
  leaveOutUnreadable,
  withoutUnreadable,
} from './unreadableImages'
import {
  buildRequestBody,
  DISPATCH_HEADERS,
  DISPATCH_PARAM_KEY,
  type DispatchIdentity,
} from './requestBody'

/**
 * Create a custom fetch function that injects additional parameters into the
 * request body, normalising key names for OpenAI-compatible APIs:
 * - `max_output_tokens` is remapped to `max_tokens`
 * - client-side-only keys (e.g. `ctx_len`) are stripped
 *
 * Also rewrites OpenAI-shape error bodies on non-OK responses so the inner
 * `error.message` is cleaned of stack-trace noise before the AI SDK surfaces
 * it to the UI.
 */
export function createCustomFetch(
  baseFetch: typeof globalThis.fetch,
  parameters: Record<string, unknown>,
  keepLlamacppOnly = false,
  onLlamacppServerError?: () => void,
  filterNamedSseEvents = false
): typeof globalThis.fetch {
  const dispatch = parameters[DISPATCH_PARAM_KEY] as DispatchIdentity | undefined
  // Told apart here already: what OpenRouter says of a call is kept by its id.
  const callIds = new Set<string>()

  const prepareResponse = (res: Response): Response => {
    // OpenAI-compatible servers may interleave custom named SSE events (e.g.
    // tool-progress) with chat.completion.chunk data; the AI SDK validates
    // every data line against the chunk schema, so strip non-default events.
    // Opt-in only: Anthropic and the OpenAI Responses API use named SSE
    // events as their protocol, so filtering there blanks the whole stream.
    const contentType = res.headers.get('content-type') || ''
    if (!res.body || !contentType.includes('text/event-stream')) return res
    const body = wholeWhenItSaysSo(res.body)
    return new Response(
      filterNamedSseEvents
        ? sanitizeOpenAiToolCallSseEvents(filterDefaultSseEvents(body), callIds)
        : body,
      { status: res.status, statusText: res.statusText, headers: res.headers }
    )
  }

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (dispatch?.session) {
      // The transport records what it is about to send; without knowing whose
      // conversation this is, the record could not be found again.
      const headers = new Headers(init?.headers ?? {})
      headers.set(DISPATCH_HEADERS.session, dispatch.session)
      if (dispatch.run) headers.set(DISPATCH_HEADERS.run, dispatch.run)
      if (dispatch.thread) headers.set(DISPATCH_HEADERS.thread, dispatch.thread)
      if (dispatch.agent) headers.set(DISPATCH_HEADERS.agent, dispatch.agent)
      if (dispatch.provider)
        headers.set(DISPATCH_HEADERS.provider, dispatch.provider)
      init = { ...init, headers }
    }
    let rawBody: Record<string, unknown> | null = null
    if (init?.method === 'POST' || !init?.method) {
      try {
        rawBody = init?.body ? JSON.parse(init.body as string) : {}
      } catch (e) {
        throw new Error(
          `Failed to parse request body as JSON: ${e instanceof Error ? e.message : String(e)}`
        )
      }
      for (const id of callsIn(rawBody!)) callIds.add(id)
      const body = buildRequestBody(rawBody!, true, parameters, keepLlamacppOnly)
      leaveOutUnreadable(requestUrlOf(input), body)
      init = { ...init, body: JSON.stringify(body) }
    }

    const origin = originOf(requestUrlOf(input))
    let res: Response
    try {
      res = await baseFetch(input, init)
    } catch (err) {
      const failure = describeTransportFailure(err)
      if (!failure) throw err
      // The URL belongs with the summary; the raw cause stays on its own line.
      const friendly = withTransportDetail(
        `${failure.friendly} (${requestUrlOf(input)})`,
        failure.detail
      )
      // A real request just failed at the transport layer. That, and only
      // that, is what marks a provider offline — nothing probes for it.
      if (origin) {
        useProviderReachability
          .getState()
          .markUnreachable(origin, friendly)
      }
      throw new Error(friendly)
    }
    // Answered at all: whatever was wrong with the endpoint is over. A 4xx is
    // still an answer, so it clears the offline mark too.
    if (origin) useProviderReachability.getState().markReachable(origin)
    if (res.ok) return prepareResponse(res)

    const isLlamacpp500 = keepLlamacppOnly && res.status === 500

    let parsed: { error?: { message?: unknown; [k: string]: unknown } } | null =
      null
    let body = ''
    try {
      body = await res.clone().text()
      const contentType = res.headers.get('content-type') || ''
      if (contentType.includes('json')) parsed = JSON.parse(body)
    } catch {
      parsed = null
    }

    const innerMessage =
      typeof parsed?.error?.message === 'string'
        ? (parsed.error.message as string)
        : null

    if (isLlamacpp500 && !innerMessage) {
      // 500 with no JSON body = router couldn't reach the child (crash). Recover.
      onLlamacppServerError?.()
      const synthMessage = LLAMACPP_CRASH_MESSAGE
      const nextBody = JSON.stringify({
        error: {
          message: synthMessage,
          code: 500,
          type: 'llamacpp_server_error',
        },
      })
      return new Response(nextBody, {
        status: res.status,
        statusText: res.statusText,
        headers: { 'content-type': 'application/json' },
      })
    }

    // What it says, in whichever shape: only OpenAI's own is `error.message`.
    const said = innerMessage ?? wordsOf(body)
    if (!said) return res
    // Of what the model wrote: no picture and no setting is to blame for that.
    const ofTheRequest = res.status < 500 && !refusesItsReply(body)

    // Image-rejection auto-retry: a model marked as having vision that has
    // none rejects any request carrying an image, and the image stays in the
    // thread history, so every later turn would fail the same way. Retry once
    // with each image replaced by a short note and tell the user why.
    if (
      rawBody &&
      ofTheRequest &&
      isImageInputRejection(said) &&
      typeof init?.body === 'string'
    ) {
      // A fresh parse of what was sent, so rawBody keeps its images for the
      // sampling retry below.
      const textOnlyBody = JSON.parse(init.body) as Record<string, unknown>
      if (stripImagePartsInBody(textOnlyBody, imagesAllowed(said)) > 0) {
        const retry = await baseFetch(input, {
          ...init,
          body: JSON.stringify(textOnlyBody),
        })
        if (retry.ok) {
          notifyImagesStripped(said)
          return prepareResponse(retry)
        }
        // Retry also failed — fall through to surface the cleaned original error.
      }
    }

    // One picture that it cannot read is refused with every later turn as well.
    if (
      rawBody &&
      ofTheRequest &&
      isAboutTheRequest(res.status) &&
      isImageUnreadable(said) &&
      typeof init?.body === 'string'
    ) {
      const retry = await withoutUnreadable(requestUrlOf(input), init.body, (body) =>
        baseFetch(input, { ...init, body })
      )
      if (retry) {
        notifyImagesStripped(said, true)
        return prepareResponse(retry)
      }
    }

    // Sampling-rejection auto-retry: when the upstream complains about an
    // injected parameter (top_k on OpenAI, temp+top_p on Anthropic, etc.),
    // retry once with all our injected params stripped, surface a toast so
    // the user knows their popover knob was ignored this turn, and return
    // the bare-body response. Only attempts when we have a captured body
    // and the request looked like a chat completion / messages POST.
    if (
      rawBody &&
      ofTheRequest &&
      isSamplingParamRejection(said) &&
      Object.keys(parameters).length > 0
    ) {
      const bareInit = {
        ...init,
        body: JSON.stringify(buildRequestBody(rawBody, false, parameters, keepLlamacppOnly)),
      }
      const retry = await baseFetch(input, bareInit)
      if (retry.ok) {
        notifySamplingStripped(said)
        return prepareResponse(retry)
      }
      // Retry also failed — fall through to surface the cleaned original error.
    }

    if (!innerMessage) return res
    const cleaned = cleanUpstreamErrorMessage(innerMessage)
    if (cleaned === innerMessage) return res
    const nextBody = JSON.stringify({
      ...parsed,
      error: { ...parsed!.error, message: cleaned },
    })
    return new Response(nextBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
  }
}

let lastImageNoticeAt = 0
function notifyImagesStripped(reason: string, unreadable = false): void {
  const now = Date.now()
  if (now - lastImageNoticeAt < 3000) return
  lastImageNoticeAt = now
  void import('sonner')
    .then(({ toast }) => {
      toast.warning('Images left out', {
        description: unreadable
          ? `${cleanUpstreamErrorMessage(reason)} — the server could not read an image, so the request was sent without it. The file may be damaged.`
          : `${cleanUpstreamErrorMessage(reason)} — request retried without its images. If this model has no vision, turn off Vision in its model settings.`,
      })
    })
    .catch(() => {
      console.warn('[image-retry]', reason)
    })
}
