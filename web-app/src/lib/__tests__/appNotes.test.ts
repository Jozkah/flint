import { describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'

vi.mock('@/hooks/useModelProvider', () => ({ useModelProvider: { getState: () => ({}) } }))

import { APP_NOTE, isAppNote } from '@/lib/appNotes'
import { compactHistory, summaryMessage, type CompactionRecord } from '@/lib/compaction'
import { trimMessages } from '@/lib/context-manager'
import { userMessageText } from '@/lib/ccContextHooks'
import { lastUserQuestion } from '@/lib/coworkActivityRecorder'
import { groupsToOffer } from '@/lib/coworkToolGroups'
import { lastUserText, latestUserMessage } from '@/lib/coworkTransportMessages'
import { mcpRankContextFrom } from '@/lib/mcp-orchestrator/tool-budget'
import { latestUserText } from '@/lib/skillActivation'
import { lastUserText as lastAsked } from '@/components/shell/nav/RowPreview'
import { useCoworkSessions } from '@/hooks/useCoworkSessions'

const says = (id: string, role: UIMessage['role'], text: string, metadata?: object): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) }) as UIMessage

const asked = says('u0', 'user', 'write the essay on lighthouses')
const half = says('a0', 'assistant', 'Half of it')
// Its words would load the browser and the messaging tools.
const note = says(
  'n0',
  'user',
  'Your last message was cut off. It ended with these words:\n\nopen the page in the browser and send a reply',
  APP_NOTE
)

/** What the app does with the user's request must not change with its own notes. */
describe('a note the app wrote in the place of the user', () => {
  const readers: Record<string, (messages: UIMessage[]) => unknown> = {
    'the tools a run starts with': (history) => groupsToOffer({ text: '', history }),
    'the ranking of MCP tools': (messages) => mcpRankContextFrom(messages, () => undefined).queries,
    'the skills a message activates': latestUserText,
    'the model and the assistant a message is routed to': latestUserMessage,
    'the request the system prompt is built for': lastUserText,
    'the last question in the list of sessions': lastAsked,
    'the name of the run': lastUserQuestion,
  }
  for (const [what, read] of Object.entries(readers)) {
    it(`does not decide ${what}`, () => {
      expect(read([asked, half, note])).toEqual(read([asked, half]))
    })
  }

  it('is not put before the hooks for what the user sends', () => {
    expect(userMessageText(asked)).toBe('write the essay on lighthouses')
    expect(userMessageText(note)).toBe('')
  })

  it('is no reason to cut the question itself out of a full window', () => {
    const long = says('a1', 'assistant', 'word '.repeat(4000))
    const { messages } = trimMessages([asked, long, note], {
      maxContextTokens: 1000,
      maxOutputTokens: 100,
      autoCompact: false,
    })
    expect(messages).toContain(asked)
  })

  it('goes with the answer when that is taken again', () => {
    const { createSession, commitTurns, rewindToLastUser } = useCoworkSessions.getState()
    const id = createSession()
    commitTurns(
      id,
      [
        { role: 'user', content: 'write the essay on lighthouses' },
        { role: 'assistant', content: 'Half of it and the rest' },
      ],
      [asked, half, note, says('a1', 'assistant', ' and the rest')],
      []
    )
    rewindToLastUser(id)
    const session = useCoworkSessions.getState().sessions.find((one) => one.id === id)!
    expect(session.messages.map((m) => m.id)).toEqual(['u0'])
  })

  // "Continue" in the run's summary, and after the app was closed in the middle.
  it.each([
    ['"Continue"', { hidden: true }, says('n1', 'user', 'Finish what is left.', APP_NOTE)],
    ['"Continue" after a change by hand', { hidden: true }, says('n1', 'user', 'Finish what is left.\n\nThe user edited a.ts.', APP_NOTE)],
    ['a recovered run', {}, says('n1', 'user', 'Note from Flint (not typed by the user): it was interrupted.')],
  ])('is where the answer is taken again from when the row above it is %s', (_, mark, request) => {
    const { createSession, commitTurns, rewindToLastUser } = useCoworkSessions.getState()
    const id = createSession()
    const [text] = (request.parts[0] as { text: string }).text.split('\n')
    commitTurns(
      id,
      [
        { role: 'user', content: 'write the essay on lighthouses' },
        { role: 'assistant', content: 'Half of it' },
        { role: 'user', content: text, ...mark },
        { role: 'assistant', content: 'and the rest' },
      ],
      [asked, half, request, says('a1', 'assistant', 'and'), note, says('a2', 'assistant', 'the rest')],
      []
    )
    rewindToLastUser(id)
    const session = useCoworkSessions.getState().sessions.find((one) => one.id === id)!
    expect(session.turns.at(-1)?.content).toBe(text)
    expect(session.messages.at(-1)?.id).toBe('n1')
  })

  // Folded, the request travels on in the summary. What the summary says beside
  // it is not what the user asked for.
  it('does not hide the request a summary carries on', () => {
    const summary = summaryMessage(
      { at: 1, summary: 'It read the page in the browser.', summarizedCount: 3 } as CompactionRecord,
      'write the essay on lighthouses'
    )
    const folded = [summary, half, note]
    expect(lastUserText(folded)).toBe('write the essay on lighthouses')
    expect(lastAsked(folded)).toBe('write the essay on lighthouses')
    expect(latestUserText(folded)?.text).toBe('write the essay on lighthouses')
    expect(latestUserMessage(folded)?.text).toBe('write the essay on lighthouses')
  })

  // The model, the assistant and the skills are chosen once for each request.
  it('is not a new request once it is folded', async () => {
    const work = Array.from({ length: 6 }, (_, n) => says(`w${n}`, 'assistant', `Step ${n} is done.`))
    const fold = async (messages: UIMessage[]) => {
      const out = (await compactHistory(messages, {
        reason: 'threshold',
        keepRecent: 2,
        splitTurn: true,
        summarize: async () => 'Six steps are done.',
      }))!
      expect(out.messages.map((m) => m.id)).not.toContain('u0')
      return out.messages
    }
    const once = await fold([asked, ...work, note, says('a9', 'assistant', 'and on')])
    const twice = await fold([...once, ...work.map((m) => ({ ...m, id: `x${m.id}` }))])
    for (const folded of [once, twice]) {
      expect(latestUserMessage(folded)).toEqual(latestUserMessage([asked]))
      expect(latestUserText(folded)).toEqual(latestUserText([asked]))
      expect(lastUserQuestion(folded)).toBe('write the essay on lighthouses')
    }
  })

  it('is known by what it says where an earlier version saved it', () => {
    expect(isAppNote(says('n', 'user', 'Note from Flint (not typed by the user): go on.'))).toBe(true)
    expect(isAppNote(asked)).toBe(false)
  })
})
