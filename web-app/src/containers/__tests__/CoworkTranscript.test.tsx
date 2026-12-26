import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const m = vi.hoisted(() => ({ setPrompt: vi.fn(), empty: null as null | Record<string, any> })) // eslint-disable-line @typescript-eslint/no-explicit-any

vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('@/containers/CoworkEmptyState', () => ({
  CoworkEmptyState: (p: Record<string, unknown>) => {
    m.empty = p
    return <div data-testid="empty" />
  },
}))
vi.mock('@/hooks/usePrompt', () => ({
  usePrompt: Object.assign(() => '', { getState: () => ({ setPrompt: m.setPrompt }) }),
}))
vi.mock('@/containers/MessageItem', () => ({
  MessageItem: ({ message, view }: { message: { id: string }; view?: { runGoesOn?: boolean } }) => (
    <div data-testid={`msg-${message.id}`} data-goes-on={view?.runGoesOn === true} />
  ),
}))
vi.mock('@/components/ai-elements/conversation', () => ({
  Conversation: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ConversationContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ConversationScrollButton: () => null,
}))
vi.mock('@/lib/coworkTurns', async (original) => ({
  ...(await original<typeof import('@/lib/coworkTurns')>()),
  segmentAssistantMessage: (msg: unknown) => [msg],
  workflowSegmentIndex: () => -1,
}))
vi.mock('@/lib/coworkActivity', () => ({ workflowAnchoredAt: () => null }))
// Needs a router, and only a running session draws it.
vi.mock('@/components/PromptProgress', () => ({ PromptProgress: () => null }))
vi.mock('@/lib/assistantSwitch', () => ({ switchedFromOf: () => undefined }))

import { coworkTurnsToUIMessages } from '@/lib/coworkTurns'
import type { CoworkTurn } from '@/types/coworkSession'
import { CoworkTranscript } from '../CoworkTranscript'

const base = {
  transcriptRef: { current: null },
  displayedTurns: [],
  folder: '/proj',
  effective: { access: 'review' },
  attachFolder: vi.fn(),
  widgetHost: {},
  openToolPath: vi.fn(),
  checkToolPath: vi.fn(),
  toolPathExists: vi.fn(),
  openToolDiff: vi.fn(),
  displayToolPath: (p: string) => p,
  pathLinkRoots: [],
  windowStart: 0,
  setEarlierShown: vi.fn(),
  session: { id: 's1' },
  earlierPages: 0,
  messageWeights: [],
  uiMessages: [],
  activity: { workflows: {}, tasks: {} },
  running: false,
  snapshotByAnchor: new Map(),
  snapshotByMessageId: new Map(),
  runOutcome: null,
  browserReports: [],
  memoryProposals: [],
}

const show = (over: Record<string, unknown> = {}) =>
  render(<CoworkTranscript {...(base as never)} {...(over as never)} />)

describe('CoworkTranscript', () => {
  it('shows the empty state before any turn and wires its actions', async () => {
    show()
    expect(screen.getByTestId('empty')).toBeTruthy()
    expect(m.empty?.folder).toBe('/proj')
    expect(m.empty?.access).toBe('review')
    m.empty?.onPick('hello')
    expect(m.setPrompt).toHaveBeenCalledWith('hello')
    m.empty?.onAttachFolder()
    expect(base.attachFolder).toHaveBeenCalled()
  })

  it('offers earlier messages only when the window hides some, and asks for one more page', async () => {
    const setEarlierShown = vi.fn()
    const { unmount } = show({
      displayedTurns: [{ id: 't1' }],
      uiMessages: [{ id: 'a', parts: [] }, { id: 'b', parts: [] }],
      windowStart: 0,
    })
    expect(screen.queryByTestId('show-earlier-messages')).toBeNull()
    unmount()
    show({
      displayedTurns: [{ id: 't1' }],
      uiMessages: [{ id: 'a', parts: [] }, { id: 'b', parts: [] }],
      windowStart: 1,
      messageWeights: [1, 1],
      setEarlierShown,
    })
    expect(screen.queryByTestId('msg-a')).toBeNull()
    expect(screen.getByTestId('msg-b')).toBeTruthy()
    await userEvent.click(screen.getByTestId('show-earlier-messages'))
    expect(setEarlierShown).toHaveBeenCalledWith({ sid: 's1', pages: 1 })
  })

  describe('a run that ended without a whole answer', () => {
    const asked: CoworkTurn = { role: 'user', content: 'write it' }
    const said: CoworkTurn = { role: 'assistant', content: 'It is printed with pri' }
    const ended = (displayedTurns: CoworkTurn[], unfinished?: string, over = {}) => {
      const runRequest = vi.fn()
      show({
        displayedTurns,
        uiMessages: coworkTurnsToUIMessages(displayedTurns, 's1', { omitHiddenTurns: true }),
        runEnding: { stoppedBy: 'done', unfinished },
        runOutcome: { status: 'completed', resultLocation: { paths: [] }, checks: [], claims: [], unresolved: [] },
        stoppedBy: 'done',
        runRequest,
        ...over,
      })
      return runRequest
    }

    it('says that the answer was cut off, and goes on from where it stopped', async () => {
      const runRequest = ended([asked, said], 'cut')
      expect(screen.getByTestId('reply-cut-off')).toHaveTextContent('Cut off at the reply limit')
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
      const [request, , hidden] = runRequest.mock.calls[0]
      expect(request).toContain('It is printed with')
      expect(request).not.toContain('pri\n')
      expect(hidden).toBe(true)
    })

    it('says that nothing was answered, and tries again', async () => {
      const runRequest = ended([asked], 'silent')
      expect(screen.getByTestId('cowork-run-notice')).toHaveTextContent('The run ended without a reply.')
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(runRequest).toHaveBeenCalledWith(null)
    })

    it('says so too when it was only asked to go on', () => {
      ended([asked, said, { role: 'user', content: 'Go on.', hidden: true }], 'silent')
      expect(screen.getByTestId('cowork-run-notice')).toBeTruthy()
    })

    // The message itself says it there.
    it('says so once where the run left something to see', () => {
      ended([asked, { role: 'tool', content: '', callId: 'c1', name: 'read', status: 'done' }], 'silent')
      expect(screen.queryByTestId('cowork-run-notice')).toBeNull()
    })

    it('says nothing of an answer that is whole, nor while the next run is on', () => {
      ended([asked, said])
      ended([asked, said], 'cut', { running: true })
      expect(screen.queryByTestId('reply-cut-off')).toBeNull()
    })
  })

  describe('a run that compacted its history on the way', () => {
    const rows = [
      { id: 'ask', role: 'user', parts: [{ type: 'text', text: 'write it' }] },
      { id: 'first', role: 'assistant', parts: [{ type: 'tool-write', state: 'output-available' }] },
      {
        id: 'fold',
        role: 'assistant',
        parts: [{ type: 'data-compaction', data: { at: 1, summarizedCount: 2, summary: 's' } }],
      },
      { id: 'rest', role: 'assistant', parts: [{ type: 'text', text: 'Written.' }] },
    ]
    const transcript = (uiMessages: unknown[], running = false) =>
      show({ displayedTurns: [{ id: 't1' }], uiMessages, running })

    it('draws the divider as a divider, not as a model that answered nothing', () => {
      transcript(rows)
      expect(screen.getByText(/2 earlier messages summarized/)).toBeTruthy()
      expect(screen.queryByTestId('msg-fold')).toBeNull()
    })

    it('does not take the part above the divider for the end of the run', () => {
      transcript(rows)
      expect(screen.getByTestId('msg-first').dataset.goesOn).toBe('true')
      expect(screen.getByTestId('msg-rest').dataset.goesOn).toBe('false')
    })

    it('nor while the run has yet to write below it', () => {
      const { unmount } = transcript(rows.slice(0, 3), true)
      expect(screen.getByTestId('msg-first').dataset.goesOn).toBe('true')
      unmount()
      // It did end there: then the part above it is the end.
      transcript(rows.slice(0, 3))
      expect(screen.getByTestId('msg-first').dataset.goesOn).toBe('false')
    })
  })
})
