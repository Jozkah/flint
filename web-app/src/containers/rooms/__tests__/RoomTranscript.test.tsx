import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { asJournal, createFakeApi, makeMessage, makeRoom, renderWithApi } from './roomsTestUtils'
import { RoomTranscript } from '../RoomTranscript'
import { t } from './roomsT'
import { useInterfaceSettings } from '@/hooks/useInterfaceSettings'

vi.mock('@/i18n/react-i18next-compat', async () => {
  const u = await import('./roomsT')
  return { useTranslation: () => ({ t: u.t }), i18n: { t: u.t } }
})

// The markdown renderer is defer-rendered and covered by its own tests; here we
// only care that the transcript delegates to it and never emits raw HTML. The
// stub renders the (already mention-linkified) content as text.
vi.mock('@/containers/RenderMarkdown', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  RenderMarkdown: ({ content }: any) => <div data-testid="render-markdown">{content}</div>,
}))

const byKind = (kind: string) =>
  screen.getAllByTestId('room-message').filter((el) => el.getAttribute('data-kind') === kind)

describe('RoomTranscript', () => {
  it('renders every message kind with attribution, addressing and badges', () => {
    const room = makeRoom({ moderator: { enabled: true, name: 'Mod', model: null } })
    const call = makeMessage({
      author: { kind: 'moderator', name: 'Mod' },
      kind: 'vote-call',
      text: 'Adopt plan X',
    })
    const messages = [
      makeMessage({ text: 'Opening', to: { kind: 'participant', participantId: 'p2' } }),
      makeMessage({
        author: { kind: 'moderator', name: 'Mod' },
        kind: 'moderator-note',
        text: 'Two camps',
        directive: { next: 'Bob', request: null, disagreements: ['Scope of X'], converged: false, stop: false, reason: '' },
      }),
      makeMessage({ author: { kind: 'user' }, kind: 'user', text: 'Please focus', to: { kind: 'moderator' } }),
      makeMessage({ author: { kind: 'system' }, kind: 'system', text: 'Bob is unavailable' }),
      call,
      makeMessage({ kind: 'vote', text: 'Yes', vote: { callId: call.id, choice: 'agree', proposal: 'Adopt plan X' } }),
      makeMessage({
        author: { kind: 'participant', participantId: 'p2', name: 'Bob' },
        kind: 'vote',
        text: 'No',
        vote: { callId: call.id, choice: 'disagree', proposal: 'Adopt plan X' },
      }),
      makeMessage({ kind: 'final-position', text: 'X is fine' }),
      makeMessage({
        author: { kind: 'moderator', name: 'Mod' },
        kind: 'synthesis',
        text: 'We adopt X.',
        dissent: [{ participantId: 'p2', name: 'Bob', position: 'X is too risky' }],
      }),
      makeMessage({ kind: 'speech', text: 'Half a thou', status: 'interrupted' }),
      makeMessage({
        author: { kind: 'participant', participantId: 'p2', name: 'Bob' },
        kind: 'error',
        text: '',
        status: 'failed',
        error: { code: 'rate_limited', message: 'Rate limit hit' },
      }),
    ]
    render(<RoomTranscript room={room} journal={asJournal(messages)} liveTurn={null} />)
    // Only the newest messages mount at first; reveal the rest.
    while (screen.queryByTestId('room-transcript-load-earlier')) {
      fireEvent.click(screen.getByTestId('room-transcript-load-earlier'))
    }

    const [speech, interrupted] = byKind('speech')
    // Name in the participant's colour, role and model muted beside it.
    expect(within(speech).getByText('Alice')).toBeInTheDocument()
    expect(speech.querySelector('header')).toHaveTextContent('Alice · skeptic · tool-model')
    expect(within(speech).getByText('to @Bob')).toBeInTheDocument()
    expect(within(interrupted).getByText('Interrupted')).toBeInTheDocument()

    const note = byKind('moderator-note')[0]
    expect(within(note).getByText('Mod · Moderator')).toBeInTheDocument()
    expect(within(note).getByText('Scope of X')).toBeInTheDocument()

    const user = byKind('user')[0]
    expect(within(user).getByText('You')).toBeInTheDocument()
    expect(within(user).getByText('to @moderator')).toBeInTheDocument()

    expect(byKind('system')[0]).toHaveTextContent('Bob is unavailable')

    const voteCall = byKind('vote-call')[0]
    expect(within(voteCall).getByTestId('vote-tally')).toHaveTextContent('Agree 1 · Disagree 1 · Abstain 0')
    expect(screen.getByText('Vote: Agree')).toBeInTheDocument()
    expect(screen.getByText('Vote: Disagree')).toBeInTheDocument()

    expect(within(byKind('final-position')[0]).getByText('Final position')).toBeInTheDocument()

    const synthesis = byKind('synthesis')[0]
    const dissent = within(synthesis).getByRole('region', { name: 'Dissent' })
    expect(dissent).toHaveTextContent('Bob')
    expect(dissent).toHaveTextContent('X is too risky')
    expect(within(synthesis).getByText('We adopt X.')).toBeInTheDocument()

    const error = byKind('error')[0]
    expect(error).toHaveAttribute('data-status', 'failed')
    expect(within(error).getByText('Failed')).toBeInTheDocument()
    expect(within(error).getByTestId('message-error')).toHaveTextContent('Rate limit hit')
  })

  it('mounts only the newest messages of a long journal and loads earlier on demand', () => {
    const messages = Array.from({ length: 30 }, (_, i) => makeMessage({ text: `line-${i}` }))
    render(<RoomTranscript room={makeRoom()} journal={asJournal(messages)} liveTurn={null} />)
    expect(screen.queryByText('line-0')).toBeNull()
    expect(screen.getByText('line-29')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('room-transcript-load-earlier'))
    expect(screen.getAllByTestId('render-markdown').length).toBeGreaterThan(10)
  })

  it('renders message text through the markdown renderer, never as raw HTML or scripts', () => {
    const text = '<script>window.__pwned = true</script>\n**bold** <img src=x onerror=alert(1)>'
    const { container } = render(
      <RoomTranscript room={makeRoom()} journal={asJournal([makeMessage({ text })])} liveTurn={null} />
    )
    // Delegated to the shared markdown renderer (so **bold** etc. format), which
    // has its own rendering + sanitization tests.
    expect(screen.getAllByTestId('render-markdown').length).toBeGreaterThan(0)
    // Raw HTML and scripts never become live elements or execute.
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined()
  })

  it('highlights messages addressed to the user', () => {
    render(
      <RoomTranscript
        room={makeRoom()}
        journal={asJournal([makeMessage({ text: 'What do you think?', to: { kind: 'user' } })])}
        liveTurn={null}
      />
    )
    const msg = screen.getByTestId('room-message')
    expect(msg).toHaveAttribute('data-addressed-to-user', 'true')
    expect(within(msg).getByText('Addressed to you')).toBeInTheDocument()
    expect(within(msg).getByText('to you')).toBeInTheDocument()
  })

  it('says that the server of a participant is being waited for', () => {
    render(
      <RoomTranscript
        room={makeRoom()}
        journal={[]}
        liveTurn={{
          roomId: 'r1',
          turnId: 't1',
          author: { kind: 'participant', participantId: 'p2', name: 'Bob' },
          text: '',
          startedAt: 1,
          waiting: { reason: 'llm-host could not connect', until: Date.now() + 12_000, attempt: 2 },
        }}
      />
    )
    const card = screen.getByTestId('room-live-turn')
    expect(card).toHaveTextContent('llm-host could not connect')
    expect(card).toHaveTextContent('retryingIn')
    expect(card).not.toHaveTextContent(t('rooms:transcript.thinking'))
  })

  it('uses a polite log for complete messages and streams the live turn outside it', () => {
    render(
      <RoomTranscript
        room={makeRoom()}
        journal={asJournal([makeMessage({ text: 'done' })])}
        liveTurn={{
          roomId: 'r1',
          turnId: 't9',
          author: { kind: 'participant', participantId: 'p2', name: 'Bob' },
          text: 'partial <b>reply</b>',
          startedAt: 1,
        }}
      />
    )
    const log = screen.getByRole('log', { name: 'Discussion transcript' })
    expect(log).toHaveAttribute('aria-live', 'polite')
    const liveTurn = screen.getByTestId('room-live-turn')
    expect(log).not.toContainElement(liveTurn)
    expect(liveTurn).toHaveTextContent('Bob · expert · tool-model')
    // The live turn renders as markdown too; raw HTML is never emitted.
    expect(liveTurn).toHaveTextContent('partial')
    expect(liveTurn).toHaveTextContent('reply')
    expect(liveTurn.querySelector('b')).toBeNull()
  })

  it('shows an empty state', () => {
    render(<RoomTranscript room={makeRoom()} journal={[]} liveTurn={null} />)
    expect(screen.getByText('Nothing has been said yet.')).toBeInTheDocument()
  })

  it('drops the redundant "[name to user]:" attribution prefix from the body', () => {
    const msg = makeMessage({ text: '[b to User]: Here is my point.' })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    const md = screen.getByTestId('render-markdown')
    expect(md.textContent).toBe('Here is my point.')
  })

  it('shows a compacting indicator on the live turn', () => {
    const live = {
      roomId: 'r1',
      turnId: 't9',
      author: { kind: 'participant' as const, participantId: 'p2', name: 'Bob' },
      text: '',
      startedAt: 1,
      compacting: true,
    }
    render(
      <RoomTranscript
        room={makeRoom()}
        journal={asJournal([makeMessage({ text: 'earlier' })])}
        liveTurn={live}
      />
    )
    expect(screen.getByText(/^Compacting/)).toBeInTheDocument()
    expect(
      screen.getByText(/Summarising earlier messages that no longer fit/)
    ).toBeInTheDocument()
  })

  it('repairs pseudo <bash> tool blocks into a real code fence', () => {
    const msg = makeMessage({ text: 'Let me check: <bash> ```bash ls -la ``` </bash> done.' })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    const md = screen.getByTestId('render-markdown')
    // The wrapper tags are gone and the fence is reflowed onto its own lines.
    expect(md.textContent).not.toContain('<bash>')
    expect(md.textContent).toContain('```bash\nls -la\n```')
  })

  it('marks a reply cut at the reply limit and asks that participant to continue (L-002)', () => {
    const { api } = createFakeApi()
    const msg = makeMessage({ text: 'Photosynthesis is', finishReason: 'length', usage: { inputTokens: 5, outputTokens: 12, estimated: false } })
    renderWithApi(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />, api)
    const note = screen.getByTestId('reply-cut-off')
    expect(note).toHaveTextContent('common:replyCutOff.withTokens')
    fireEvent.click(within(note).getByRole('button', { name: 'common:continue' }))
    expect(api.controller.sendUserMessage).toHaveBeenCalledWith(
      'r1',
      'Continue your previous answer from where it was cut off.',
      { kind: 'participant', participantId: 'p1' }
    )
  })

  it('labels the catch-up answer of a late joiner with the earlier questions it covers (R-043)', () => {
    const msg = makeMessage({
      text: 'Answers to all three.',
      compare: { provider: 'openai', model: 'm', catchUp: [{ id: 'q1', text: 'First?' }, { id: 'q2', text: 'Second?' }] },
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    const box = screen.getByTestId('compare-catch-up')
    expect(box).toHaveTextContent('Catch-up: also answered 2 earlier questions')
    expect(within(box).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['First?', 'Second?'])
  })

  it('marks a cut compare answer without a Continue (a message there is a new question)', () => {
    const msg = makeMessage({
      text: 'Photosynthesis is',
      finishReason: 'length',
      compare: { provider: 'openai', model: 'm' },
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    expect(screen.getByTestId('reply-cut-off')).toHaveTextContent('common:replyCutOff.plain')
    expect(within(screen.getByTestId('reply-cut-off')).queryByRole('button')).toBeNull()
  })

  it("counts the summary's lines from the turn's diff, like its change card (R-046)", () => {
    const msg = makeMessage({
      text: 'Appended.',
      toolCalls: [
        {
          name: 'edit',
          ok: true,
          args: { path: 'a.md', old_string: 'one\ntwo', new_string: 'one\ntwo\nthree\nfour' },
        },
      ],
      changes: { files: [{ path: 'a.md', additions: 2, deletions: 0 }] },
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    const summary = screen.getByTestId('tool-trace-summary')
    expect(summary).toHaveTextContent('+2')
    expect(summary).toHaveTextContent('−0')
  })

  it('folds tool calls into a one-line summary, then chips, then the full view', () => {
    const msg = makeMessage({
      text: 'Looked it up.',
      toolCalls: [
        { name: 'read', ok: true, args: { path: 'notes.md' }, output: 'FILE BODY' },
        { name: 'grep', ok: false, args: { pattern: 'x' }, output: 'ERROR: nope' },
      ],
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)

    const tools = screen.getByTestId('message-tools')
    // Folded by default: a summary that says what happened, no chips, no details.
    expect(screen.getByTestId('tool-trace-summary')).toHaveTextContent(/summary.read/)
    expect(screen.getByTestId('tool-trace-summary')).toHaveTextContent(/summary.failed/)
    expect(within(tools).queryByText('read')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tool-trace-details')).not.toBeInTheDocument()

    // Opened: one chip per call, failed included.
    fireEvent.click(screen.getByTestId('tool-trace-summary'))
    expect(within(tools).getAllByTestId('tool-chip')).toHaveLength(2)
    expect(screen.queryByTestId('tool-trace-details')).not.toBeInTheDocument()

    // Details: every call as a table.
    fireEvent.click(screen.getByTestId('tool-trace-toggle'))
    const details = screen.getByTestId('tool-trace-details')
    expect(within(details).getByText('path')).toBeInTheDocument()
    expect(within(details).getByText('notes.md')).toBeInTheDocument()
    expect(within(details).getByText('FILE BODY')).toBeInTheDocument()
    expect(within(details).getByText('ERROR: nope')).toBeInTheDocument()
  })

  it('shows how long each call took in the full view', () => {
    const msg = makeMessage({
      text: 'Done.',
      toolCalls: [
        { name: 'read', ok: true, args: { path: 'a' }, output: 'A', ms: 340 },
        { name: 'bash', ok: true, args: { command: 'x' }, output: 'B', ms: 2500 },
      ],
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    fireEvent.click(screen.getByTestId('tool-trace-summary'))
    fireEvent.click(screen.getByTestId('tool-trace-toggle'))
    const times = screen.getAllByTestId('tool-duration').map((e) => e.textContent)
    expect(times).toEqual(['340 ms', '2.5 s'])
  })

  it('stays folded by default in the verbose transcript view too', () => {
    useInterfaceSettings.setState({ transcriptView: 'verbose' })
    const msg = makeMessage({
      text: 'Looked it up.',
      toolCalls: [{ name: 'read', ok: true, args: { path: 'notes.md' }, output: 'FILE BODY' }],
    })
    render(<RoomTranscript room={makeRoom()} journal={asJournal([msg])} liveTurn={null} />)
    expect(screen.queryByTestId('tool-trace-details')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tool-chip')).not.toBeInTheDocument()
    useInterfaceSettings.setState({ transcriptView: 'normal' })
  })

  it.each(['quiet', 'zen'] as const)(
    '%s: draws no steps row for good calls, but still shows a failed one',
    (view) => {
      useInterfaceSettings.setState({ transcriptView: view })
      const good = makeMessage({
        text: 'Done.',
        toolCalls: [{ name: 'read', ok: true, args: { path: 'a' }, output: 'A' }],
      })
      const { unmount } = render(
        <RoomTranscript room={makeRoom()} journal={asJournal([good])} liveTurn={null} />
      )
      expect(screen.queryByTestId('tool-trace-summary')).not.toBeInTheDocument()
      unmount()
      const bad = makeMessage({
        text: 'Done.',
        toolCalls: [
          { name: 'read', ok: true, args: { path: 'a' }, output: 'A' },
          { name: 'bash', ok: false, args: { command: 'x' }, output: 'boom' },
        ],
      })
      render(<RoomTranscript room={makeRoom()} journal={asJournal([bad])} liveTurn={null} />)
      expect(screen.getByTestId('tool-trace-summary')).toBeInTheDocument()
      useInterfaceSettings.setState({ transcriptView: 'normal' })
    }
  )
})

describe('the header of a message', () => {
  it('shows how fast the reply was written, and colours the recipient like their own name', () => {
    const room = makeRoom()
    const target = room.participants[1]
    const msg = makeMessage({
      text: 'Hello.',
      to: { kind: 'participant', participantId: target.id },
      usage: { inputTokens: 10, outputTokens: 120, estimated: false, tokensPerSecond: 64.4 },
    })
    render(<RoomTranscript room={room} journal={asJournal([msg])} liveTurn={null} />)
    expect(screen.getByTestId('message-speed')).toHaveTextContent(/64/)
    const to = screen.getByTestId('message-to')
    expect(to.getAttribute('style') ?? '').toMatch(/color/)
  })

  it('draws a widget call as a card and keeps it out of the tool trace', () => {
    const room = makeRoom()
    const messages = [
      makeMessage({
        text: 'Here is the flow.',
        toolCalls: [
          { name: 'show_widget', ok: true, args: { title: 'Flow', widget_code: '<p>hi</p>' }, output: 'Widget rendered: Flow, 9 chars.' },
        ],
      }),
    ]
    render(<RoomTranscript room={room} journal={asJournal(messages)} liveTurn={null} />)
    expect(screen.getByTestId('widget-card')).toBeInTheDocument()
    expect(screen.getByTestId('widget-frame').getAttribute('sandbox')).toBe('allow-scripts')
    expect(screen.queryByTestId('message-tools')).toBeNull()
  })
})


describe('RoomTranscript system notes', () => {
  it('draws a typed note from its key in the current language, not its stored text', () => {
    const room = makeRoom()
    const messages = [
      makeMessage({
        author: { kind: 'system' },
        kind: 'system',
        text: 'Pausiert von einer alten Sprache',
        note: { key: 'availableAgain', values: { name: 'Bob' } },
      }),
      makeMessage({ author: { kind: 'system' }, kind: 'system', text: 'An old note without a key' }),
    ]
    render(<RoomTranscript room={room} journal={asJournal(messages)} liveTurn={null} />)
    const [typed, old] = byKind('system')
    expect(typed).toHaveTextContent(t('rooms:notes.availableAgain', { name: 'Bob' }))
    expect(typed).not.toHaveTextContent('Pausiert')
    expect(old).toHaveTextContent('An old note without a key')
  })
})
