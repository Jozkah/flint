/**
 * What a long run knows after its conversation was folded. The run loop, its
 * compaction and the way to the network are real; the model server is scripted.
 *
 * A summary was written from the first and last 2,000 characters of each step.
 * A step that opened five files had them all in one message, so what was in
 * them never reached the summary: the run opened the same files again, filled
 * its window with them, was summed up again, and so on until it was stopped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cowork, net, offers, says, selects, subagent } from '@/test/surfaces'
import {
  answers,
  asksForSummary,
  calls,
  completes,
  delta,
  httpError,
  scripted,
  sends,
  used,
  type Reply,
  type Sent,
} from '@/test/scriptedServer'
import { forgetAllServerLimits } from '@/lib/contextLimitRecovery'
import { SUMMARY_HEADER } from '@/lib/compaction'

const SERVICE = { provider: 'gateway', base_url: 'https://llm-host/v1', model: 'house-model' }
const WINDOW = 60_000
const FILES = 4

const tools = () => ({ open: offers('open a file'), list: offers('list a folder') })

const tokens = (what: unknown) => Math.ceil(JSON.stringify(what).length / 3.5)

/** File `name`, with what matters about it in the middle. */
const fileText = (name: string) => {
  const lines = `a line of ${name} that says nothing. `.repeat(220)
  return `${lines}\nTHE KEY OF ${name} IS ${name.toUpperCase()}-77\n${lines}`
}

/** Step `n` opens `FILES` files at once. The server finds `counts` tokens in what they hold where the app finds one. */
const opens = (n: number, counts = 1): Reply => (sent) =>
  sends(
    ...Array.from({ length: FILES }, (_, at) =>
      calls(`c${n}-${at}`, 'open', JSON.stringify({ q: `f${n}${'abcd'[at]}` }), at)
    ),
    delta({}, 'tool_calls'),
    used(20, tokens([sent.messages, sent.tools]) + Math.ceil((counts - 1) * tokens(sent.messages.filter((m) => m.role === 'tool'))))
  )(sent)

const BRIEF = '<summary>\n**Found:** the key of f1b is F1B-77, and so on for the others.\n**Open:** go on with the next files, then answer with all the keys.\n</summary>'
const text = (sent: Sent | undefined) => JSON.stringify(sent?.messages)
/** Said to the model by a summarizer that works from a transcript. */
const ofTranscript = (sent: Sent) => text(sent).includes('Summarize this earlier part')
const inPlace = (sent: Sent) => asksForSummary(sent) && !ofTranscript(sent)

/** A server that opens files for `steps` steps and then answers; `onSummary` answers what asks for a summary. */
function serve(steps: number, onSummary: Reply, counts = 1) {
  let n = 0
  const server = scripted([(sent) => (n++ < steps ? opens(n, counts) : answers('all done'))(sent)], (sent) =>
    asksForSummary(sent) ? (ofTranscript(sent) ? completes('from the transcript') : onSummary) : undefined
  )
  net.fetch = server.fetch
  return server
}

const run = (opts: Parameters<typeof cowork>[1] = {}) =>
  cowork([says('which key does each file hold?')], {
    tools,
    window: WINDOW,
    result: (call) => fileText(String((call.input as { q: string }).q)),
    ...opts,
  })

beforeEach(() => {
  vi.useFakeTimers()
  forgetAllServerLimits()
  selects(SERVICE)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the summary of a long run', () => {
  it('is written by the model where it has everything it read in front of it', async () => {
    const server = serve(8, answers(BRIEF))
    const { outcome } = await run()
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'all done' })
    const asked = server.sent.filter(asksForSummary)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.filter(ofTranscript)).toEqual([])
    // What was in the middle of every file it had opened.
    for (const name of ['f1a', 'f1b', 'f1c', 'f1d']) {
      expect(text(asked[0])).toContain(`THE KEY OF ${name} IS`)
    }
  })

  it('is asked for as any step is, so that the server has read all but the question', async () => {
    const server = serve(8, answers(BRIEF))
    await run()
    const at = server.sent.findIndex(asksForSummary)
    const [before, asked] = [server.sent[at - 1], server.sent[at]]
    expect(asked.tools).toEqual(before.tools)
    // Many servers leave the tools out of the prompt when none may be called.
    expect(asked.choice).toEqual(before.choice)
    const same = asked.messages.slice(0, -1)
    expect(before.messages.slice(0, same.length)).toEqual(same)
    expect(same.length).toBeGreaterThan(5)
  })

  it('is asked for once more, with calls turned off, where the model calls a tool instead', async () => {
    const server = serve(8, (sent) => (sent.choice === 'none' ? answers(BRIEF) : opens(99))(sent))
    const { ran } = await run()
    // What it called there was never carried out.
    expect(ran).toHaveLength(8 * FILES)
    expect(server.sent.filter(ofTranscript)).toEqual([])
    const at = server.sent.findIndex(asksForSummary)
    expect(server.sent[at + 1].choice).toBe('none')
    expect(server.sent[at + 1].messages).toEqual(server.sent[at].messages)
    expect(text(server.sent[at + 2])).toContain('the key of f1b is F1B-77')
  })

  // The first step fills the window by the app's own count. By that of the
  // service it is over the window that is set, and was taken all the same.
  it('is asked for about what the service has taken, also where that was over the window', async () => {
    selects({ ...SERVICE, window: WINDOW })
    const server = serve(3, answers(BRIEF), 2)
    const { outcome } = await run({
      result: (call) => fileText(String((call.input as { q: string }).q)).repeat(3),
    })
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'all done' })
    expect(server.sent.some(inPlace)).toBe(true)
    expect(server.sent.filter(ofTranscript)).toEqual([])
  })

  it('is what the run goes on from, with what the user asked', async () => {
    const server = serve(8, answers(BRIEF))
    await run()
    const next = server.sent[server.sent.findIndex(asksForSummary) + 1]
    expect(text(next)).toContain(SUMMARY_HEADER)
    expect(text(next)).toContain('the key of f1b is F1B-77')
    expect(text(next)).not.toContain('<summary>')
    expect(text(next)).toContain('which key does each file hold?')
    expect(text(next)).not.toContain('THE KEY OF f1b IS')
  })

  it('is written for the request at hand, where an earlier one is folded', async () => {
    const server = serve(3, answers(BRIEF))
    const earlier = Array.from({ length: 3 }, (_, n) => [
      says(`look at part ${n}`),
      { ...says(fileText(`p${n}`).repeat(2), `r${n}`), role: 'assistant' as const },
    ]).flat()
    await cowork([...earlier, says('and now name the keys')], {
      tools,
      window: WINDOW,
      result: (call) => fileText(String((call.input as { q: string }).q)),
    })
    const [asked] = server.sent.filter(inPlace)
    expect(text(asked)).toContain('look at part 0')
    expect(text(asked)).toContain('and now name the keys')
  })

  // A helper in the background is done, or mail came in: the note about it goes
  // after what the last step came back with.
  it('leaves what the model has not read yet as it is, also where a note follows it', async () => {
    const server = serve(8, answers(BRIEF))
    const { outcome } = await run({ news: 'The task "look around" has finished in the background.' })
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'all done' })
    expect(server.sent.some(inPlace)).toBe(true)
    expect(server.sent.filter(ofTranscript)).toEqual([])
    const steps = server.sent.filter((sent) => !asksForSummary(sent)).map(text)
    const unread = Array.from({ length: 8 * FILES }, (_, at) => `f${1 + Math.floor(at / FILES)}${'abcd'[at % FILES]}`)
      .filter((name) => !steps.some((step) => step.includes(`THE KEY OF ${name} IS`)))
    expect(unread).toEqual([])
  })

  it('is written in a subagent as well', async () => {
    const server = serve(6, answers(BRIEF))
    const { output } = await subagent(SERVICE, { tools, window: WINDOW, result: fileText('f1a') })
    expect(output).toBe('all done')
    const asked = server.sent.filter(asksForSummary)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every(inPlace)).toBe(true)
    expect(text(asked[0])).toContain('THE KEY OF f1a IS')
  })
})

describe('where the model writes no summary there', () => {
  it.each<[string, Reply]>([
    ['goes on with the work', answers('I will open the next files now. '.repeat(8))],
    ['calls a tool all the same', opens(99)],
    ['is cut off', sends(delta({ content: BRIEF }), delta({}, 'length'))],
    ['says next to nothing', answers('<summary>ok</summary>')],
    ['is refused', httpError(400, 'request (61000 tokens) exceeds the available context size (60000 tokens)')],
  ])('one is made from a transcript when it %s', async (_, reply) => {
    const server = serve(8, reply)
    const { outcome, ran } = await run()
    expect(outcome).toMatchObject({ stoppedBy: 'done', answer: 'all done' })
    expect(ran).toHaveLength(8 * FILES)
    expect(server.sent.some(ofTranscript)).toBe(true)
    const next = server.sent[server.sent.findIndex(ofTranscript) + 1]
    expect(text(next)).toContain('from the transcript')
    expect(text(next)).not.toContain('I will open the next files')
  })
})
