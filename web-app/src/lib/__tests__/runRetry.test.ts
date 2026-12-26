/** AH-024/AH-025: what may be retried, and how long to wait. */
import { describe, expect, it } from 'vitest'
import {
  backoffDelay,
  classifyFailure,
  decideRetry,
  failureFacts,
  isOutage,
  isRetryable,
  isTimeout,
  markRetried,
  parseRetryAfter,
  waitFor,
} from '../runRetry'

describe('classification', () => {
  it('never retries something a second attempt cannot change', () => {
    expect(classifyFailure({ status: 401 })).toBe('auth')
    expect(classifyFailure({ status: 403 })).toBe('auth')
    expect(classifyFailure({ status: 400 })).toBe('invalid')
    expect(classifyFailure({ aborted: true })).toBe('cancelled')
    expect(
      classifyFailure({ message: 'The user did not allow `bash`.' })
    ).toBe('refused')
    expect(
      classifyFailure({ message: 'stale approval', status: 200 })
    ).toBe('refused')
    for (const failure of [
      'auth',
      'invalid',
      'refused',
      'cancelled',
      'deterministic',
      'unknown',
    ] as const) {
      expect(isRetryable(failure)).toBe(false)
    }
  })

  it('retries what a second attempt might actually fix', () => {
    expect(classifyFailure({ status: 503 })).toBe('transient')
    expect(classifyFailure({ status: 408 })).toBe('transient')
    expect(classifyFailure({ status: 429 })).toBe('rate-limited')
    // Nothing answered at all.
    expect(classifyFailure({ message: 'could not connect' })).toBe('transient')
    expect(isRetryable('transient')).toBe(true)
    expect(isRetryable('rate-limited')).toBe(true)
  })

  it('does not retry a tool that failed on its own terms', () => {
    // Same inputs, same workspace, same failure -- and twenty steps spent.
    expect(
      classifyFailure({ fromTool: true, message: 'no such file' })
    ).toBe('deterministic')
  })
})

describe('reading a failure', () => {
  // The desktop transport names the address it dialled, port included.
  const unreachable = new Error(
    "Couldn't reach the provider — the connection failed. (https://llm-host/v1/chat/completions)\n" +
      'Details: llm-host:443 could not connect (resolved 203.0.113.7 [public]; selected 203.0.113.7): ' +
      'error sending request for url (https://llm-host/v1/chat/completions): client error (Connect)'
  )

  it('never reads a port as a status', () => {
    // `:443` as "HTTP 443" made every dropped HTTPS connection a bad request.
    expect(failureFacts(unreachable).status).toBe(null)
    expect(classifyFailure(failureFacts(unreachable))).toBe('transient')
    expect(
      failureFacts(new Error('http://box:503/v1 could not connect')).status
    ).toBe(null)
  })

  it('takes the status the error carries, through a retry wrapper or a cause', () => {
    const answered = Object.assign(new Error('Overloaded'), {
      statusCode: 529,
      responseHeaders: { 'Retry-After': '7' },
    })
    expect(failureFacts(answered)).toMatchObject({ status: 529, retryAfter: '7' })
    const wrapped = Object.assign(
      new Error('Failed after 3 attempts. Last error: Overloaded'),
      { errors: [new Error('first'), answered] }
    )
    expect(failureFacts(wrapped)).toMatchObject({
      status: 529,
      message: 'Overloaded',
    })
    expect(
      failureFacts(new Error('request failed', { cause: { status: 401 } })).status
    ).toBe(401)
  })

  it('reads a status the text itself spells out', () => {
    for (const [text, status] of [
      ['Provider transport failed (502)', 502],
      ['HTTP 503: upstream is down', 503],
      ['HTTP/1.1 504 Gateway Timeout', 504],
      ['429 Too Many Requests', 429],
      ['Error code: 500 - internal', 500],
      ['status code 401', 401],
    ] as const) {
      expect(failureFacts(new Error(text)).status, text).toBe(status)
    }
    expect(failureFacts('read 512 of 450 tokens').status).toBe(null)
  })

  it('finds the wait the server asked for wherever it says so', () => {
    const wait = (error: unknown) =>
      parseRetryAfter(failureFacts(error).retryAfter, Date.now())
    expect(
      wait(
        Object.assign(new Error('slow down'), {
          responseHeaders: { 'retry-after-ms': '1500' },
        })
      )
    ).toBe(1500)
    expect(
      wait(new Error('Rate limit reached. Please try again in 1m2.5s.'))
    ).toBe(62_500)
    expect(wait(new Error('Please try again in 820ms.'))).toBe(820)
    expect(wait(new Error('retry after 20 seconds'))).toBe(20_000)
    expect(
      wait(
        Object.assign(new Error('Resource exhausted'), {
          responseBody: '{"error":{"details":[{"retryDelay": "43s"}]}}',
        })
      )
    ).toBe(43_000)
    expect(wait(new Error('Please try again later.'))).toBe(null)
  })

  // Google says the same of a minute's requests and of a day's, and names a wait
  // for both. After a day's no wait helps.
  it.each([
    ['Minute', 'rate-limited', 17.596],
    ['Day', 'auth', null],
  ])("reads Google's word on a %s's quota", (quota, kind, wait) => {
    const message =
      'You exceeded your current quota, please check your plan and billing details. Please retry in 17.596s.'
    const details = [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaId: `GenerateRequestsPer${quota}PerProjectPerModel-FreeTier` }],
      },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '17s' },
    ]
    const facts = failureFacts(
      Object.assign(new Error(message), {
        statusCode: 429,
        responseBody: JSON.stringify({ error: { code: 429, message, status: 'RESOURCE_EXHAUSTED', details } }),
      })
    )
    expect(classifyFailure(facts)).toBe(kind)
    expect(parseRetryAfter(facts.retryAfter, 0)).toBe(wait && wait * 1000)
  })
})

describe('a server that refuses a connection is not a person refusing a call', () => {
  it('retries a refused socket, in any wording', () => {
    for (const message of [
      '127.0.0.1:8000 could not connect: tcp connect error: Connection refused (os error 111)',
      'No connection could be made because the target machine actively refused it. (os error 10061)',
      'connect ECONNREFUSED 127.0.0.1:11434',
    ]) {
      expect(classifyFailure({ message }), message).toBe('transient')
      expect(isOutage({ message }), message).toBe(true)
    }
    expect(
      classifyFailure({ status: 502, message: 'upstream connection refused' })
    ).toBe('transient')
  })

  it('still leaves a refusal alone', () => {
    expect(classifyFailure({ message: 'The user refused the call' })).toBe('refused')
  })
})

describe('a failure waiting cannot fix', () => {
  it('is an account out of credit, although it answers 429', () => {
    const quota =
      'You exceeded your current quota, please check your plan and billing details.'
    expect(classifyFailure({ status: 429, message: quota })).toBe('auth')
    // The same words with a delay attached are a per-minute limit.
    expect(
      classifyFailure({ status: 429, message: quota, retryAfter: '43' })
    ).toBe('rate-limited')
  })

  it('is a bad key or an untrusted certificate, with no status to say so', () => {
    expect(classifyFailure({ message: 'Incorrect API key provided' })).toBe('auth')
    expect(
      classifyFailure({ message: 'host:443 could not connect: … [certificate: expired]' })
    ).toBe('invalid')
  })

  it('is a feature the server was started without', () => {
    expect(classifyFailure({ status: 501 })).toBe('invalid')
  })

  it('is a wait longer than anyone should sit through', () => {
    const decide = (retryAfter: string) =>
      decideRetry({ facts: { status: 429, retryAfter }, attempt: 1, now: 0 })
    expect(decide('45')).toMatchObject({ retry: true, delayMs: 45_000 })
    // Said at once, with the provider's own words, not after a pointless try.
    expect(decide('3600')).toEqual({ retry: false, reason: 'rate-limited' })
  })

  it('is one the request layer already waited out', () => {
    const failure = markRetried(new Error('llm-host:443 timed out'))
    expect(
      decideRetry({ facts: failureFacts(failure), attempt: 1, now: 0 })
    ).toEqual({ retry: false, reason: 'attempts-exhausted' })
  })
})

describe('telling an outage from a fault', () => {
  it('knows a server that took too long from one it never reached', () => {
    expect(isTimeout({ status: 504 })).toBe(true)
    expect(isTimeout({ message: 'llm-host:443 timed out: operation timed out' })).toBe(true)
    expect(
      isTimeout({ message: 'llm-host:443 could not connect: operation timed out' })
    ).toBe(false)
  })

  it('takes a plain 500 for a fault, unless it says the server is down', () => {
    expect(isOutage({ status: 500, message: 'Internal Server Error' })).toBe(false)
    expect(isOutage({ status: 500, message: 'Connection error.' })).toBe(true)
  })

  it('knows a server that is down, busy or gone quiet', () => {
    for (const facts of [
      { status: 503 },
      { status: 429 },
      { message: 'llm-host:443 failed: error decoding response body' },
      { message: 'connection closed before message completed' },
      { message: 'TypeError: Failed to fetch' },
      { message: 'dns error: failed to lookup address information' },
      { message: 'all 1 model slots are busy; retry shortly' },
      { message: 'Overloaded' },
    ]) {
      expect(isOutage(facts), JSON.stringify(facts)).toBe(true)
    }
  })

  it('does not call a fault in the app or the request one', () => {
    for (const facts of [
      { status: 400 },
      { status: 401 },
      { message: "Cannot read properties of undefined (reading 'id')" },
      { message: 'the model could not be loaded: out of memory' },
      {},
    ]) {
      expect(isOutage(facts), JSON.stringify(facts)).toBe(false)
    }
  })
})

describe('when to try again', () => {
  it("waits as long as the server asked, in either spelling", () => {
    const now = Date.parse('2026-09-08T10:00:00Z')
    expect(parseRetryAfter('120', now)).toBe(120_000)
    expect(parseRetryAfter('Tue, 08 Sep 2026 10:00:30 GMT', now)).toBe(30_000)
    expect(parseRetryAfter('soon', now)).toBe(null)
    expect(parseRetryAfter(null, now)).toBe(null)
    // A date already past is not a negative wait.
    expect(parseRetryAfter('Tue, 08 Sep 2026 09:59:00 GMT', now)).toBe(0)
  })

  it('grows the wait and spreads it, so clients do not return in lockstep', () => {
    const highest = (attempt: number) =>
      backoffDelay({ attempt, random: () => 0.999 })
    expect(highest(1)).toBeLessThan(highest(2))
    expect(highest(2)).toBeLessThan(highest(3))
    // Full jitter: the same attempt can wait almost nothing.
    expect(backoffDelay({ attempt: 3, random: () => 0 })).toBe(0)
    // And never longer than the cap.
    expect(backoffDelay({ attempt: 50, random: () => 0.999 })).toBeLessThanOrEqual(
      30_000
    )
  })

  it("takes the server's own delay over its own schedule", () => {
    expect(backoffDelay({ attempt: 1, retryAfterMs: 4000, random: () => 0 })).toBe(
      4000
    )
  })

  it('gives up rather than trying forever', () => {
    const now = Date.now()
    const decision = decideRetry({
      facts: { status: 503 },
      attempt: 3,
      now,
      random: () => 0.5,
    })
    expect(decision).toEqual({ retry: false, reason: 'attempts-exhausted' })
  })

  it('reports why it will not retry, rather than just refusing', () => {
    const now = Date.now()
    expect(
      decideRetry({ facts: { status: 401 }, attempt: 1, now })
    ).toEqual({ retry: false, reason: 'auth' })
  })

  it('counts the next attempt so each one can carry its own identity', () => {
    const decision = decideRetry({
      facts: { status: 429, retryAfter: '2' },
      attempt: 1,
      now: Date.now(),
    })
    expect(decision).toMatchObject({ retry: true, attempt: 2, delayMs: 2000 })
  })
})

describe('waiting', () => {
  it('stops waiting when the run is stopped, and says so', async () => {
    const controller = new AbortController()
    const waited = waitFor(10_000, controller.signal)
    controller.abort()
    // False, so a caller cannot mistake a cancelled wait for a completed one
    // and try again anyway.
    expect(await waited).toBe(false)
  })

  it('does not start a wait a stopped run would only abandon', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(await waitFor(10_000, controller.signal)).toBe(false)
  })

  it('completes an uninterrupted wait', async () => {
    expect(await waitFor(1, undefined)).toBe(true)
  })
})
