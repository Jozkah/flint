/**
 * A child's approval request is shown on its own and answered there. Before,
 * it was visible only when its call id happened to match a tool card in the
 * parent's transcript, and a child whose second call matched nothing waited
 * forever -- found by the AH-109 Windows scenario.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/hooks/useServiceHub', () => ({ getServiceHub: () => ({}) }))

import { CoworkChildApprovals } from '../CoworkChildApprovals'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { useToolApproval } from '@/hooks/useToolApproval'

describe('CoworkChildApprovals', () => {
  beforeEach(() => {
    useToolApprovalRequests.setState({ pending: {}, queued: {} })
    useToolApproval.setState({ allowAllMCPPermissions: false })
  })

  it('shows a child’s request with its diff, and the answer reaches the child', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    let answer!: Promise<boolean>
    act(() => {
      answer = useToolApprovalRequests
        .getState()
        .requestApproval('call_1', 'write', 's1', undefined, { preview: '+beta line', origin: 'worker (its own checkout)' })
    })
    const card = await screen.findByTestId('child-approval')
    expect(card.getAttribute('data-origin')).toBe('worker (its own checkout)')
    expect(within(card).getByTestId('approval-preview').textContent).toContain('beta line')
    // The label is the translation key under the test i18n; either spelling.
    await userEvent.click(
      within(card).getByRole('button', { name: /allow ?once/i })
    )
    expect(await answer).toBe(true)
    expect(screen.queryByTestId('child-approval')).toBeNull()
  })

  it('docks one request at a time over a phone’s message box, with a reason to send', async () => {
    render(<CoworkChildApprovals sessionId="s1" docked />)
    const answers: Promise<boolean>[] = []
    act(() => {
      const ask = useToolApprovalRequests.getState().requestApproval
      answers.push(
        ask('d1', 'write', 's1', undefined, { preview: '+first', origin: 'server', taskContext: 'on the server: a.py' }),
        ask('d2', 'write', 's1', undefined, { preview: '+second', origin: 'server' })
      )
    })
    const card = await screen.findByTestId('child-approval')
    // The change and where it lands, without opening anything.
    expect(within(card).getByTestId('approval-preview')).toHaveTextContent('first')
    expect(card).toHaveTextContent('on the server: a.py')
    expect(card).toHaveTextContent('1/2')
    expect(within(card).queryByTestId('approval-details')).toBeNull()
    await userEvent.click(within(card).getByTestId('approval-deny-reason-toggle'))
    await userEvent.type(within(card).getByTestId('approval-deny-reason'), 'use b.py')
    await userEvent.click(within(card).getByRole('button', { name: /^(tools:toolApproval\.)?deny$/i }))
    expect(await answers[0]).toBe(false)
    expect(useToolApprovalRequests.getState().takeRefusalReason('d1')).toBe('use b.py')
    // The next one takes its place; its buttons pause before they answer.
    const next = await screen.findByTestId('child-approval')
    expect(within(next).getByTestId('approval-preview')).toHaveTextContent('second')
    const allow = within(next).getByRole('button', { name: /allow ?once/i })
    await vi.waitFor(() => expect(allow).toBeEnabled(), { timeout: 3000 })
    await userEvent.click(allow)
    expect(await answers[1]).toBe(true)
  })

  it('shows the attach-folder question with answers, and Not now refuses it (D1)', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    let answer!: Promise<boolean>
    act(() => {
      answer = useToolApprovalRequests
        .getState()
        .requestApproval('r1:attach-folder', 'attach_folder', 's1', undefined, {
          input: {},
          origin: 'run',
          alwaysAsk: true,
        })
    })
    const card = await screen.findByTestId('attach-folder-approval')
    expect(within(card).getByRole('button', { name: /attachFolder.choose/ })).toBeTruthy()
    await userEvent.click(within(card).getByRole('button', { name: /attachFolder.decline/ }))
    expect(await answer).toBe(false)
    expect(screen.queryByTestId('attach-folder-approval')).toBeNull()
  })

  it('Choose folder answers the attach-folder question yes', async () => {
    render(<CoworkChildApprovals sessionId="s1" compact />)
    let answer!: Promise<boolean>
    act(() => {
      answer = useToolApprovalRequests
        .getState()
        .requestApproval('r2:attach-folder', 'attach_folder', 's1', undefined, {
          input: {},
          origin: 'run',
          alwaysAsk: true,
        })
    })
    const card = await screen.findByTestId('attach-folder-approval')
    await userEvent.click(within(card).getByRole('button', { name: /attachFolder.choose/ }))
    expect(await answer).toBe(true)
  })

  it('shows a child’s flagged write with its file, line and rule, and "Write anyway" answers once', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    let answer!: Promise<boolean>
    act(() => {
      answer = useToolApprovalRequests
        .getState()
        .requestApproval('call_s', 'write', 's1', undefined, {
          origin: 'worker',
          alwaysAsk: true,
          secret: [
            { file: 'lib/env.ts', line: 2, rule: 'API key', snippet: 'k = "[redacted]"' },
          ],
        })
    })
    const card = await screen.findByTestId('child-approval')
    expect(within(card).getByTestId('secret-write-file').textContent).toBe('lib/env.ts')
    expect(within(card).getByTestId('secret-write-line').textContent).toBe('2')
    expect(within(card).getByTestId('secret-write-rule').textContent).toBe('API key')
    expect(within(card).queryByRole('button', { name: /allow ?once/i })).toBeNull()
    await userEvent.click(
      within(card).getByRole('button', { name: /write ?anyway/i })
    )
    expect(await answer).toBe(true)
  })

  // Two children whose first calls share an id. Answering the first puts the
  // second under the same pointer; a double-click must not answer it unread.
  it('pauses the buttons when the next request takes the answered one’s place', async () => {
    vi.useFakeTimers()
    try {
      render(<CoworkChildApprovals sessionId="s1" />)
      let first!: Promise<boolean>
      let second!: Promise<boolean>
      // Awaited: a write is first checked for secrets, as in the app.
      await act(async () => {
        const store = useToolApprovalRequests.getState()
        first = store.requestApproval('call_0', 'write', 's1', undefined, { preview: '+alpha', origin: 'alpha' })
        second = store.requestApproval('call_0', 'write', 's1', undefined, { preview: '+beta', origin: 'beta' })
      })
      const allow = () =>
        within(screen.getAllByTestId('child-approval')[0]).getByRole('button', {
          name: /allow ?once/i,
        })
      act(() => allow().click())
      expect(await first).toBe(true)
      expect(screen.getAllByTestId('child-approval')[0].getAttribute('data-origin')).toBe('beta')
      act(() => allow().click())
      let answered = false
      void second.then(() => (answered = true))
      await act(async () => {})
      expect(answered).toBe(false)

      act(() => vi.advanceTimersByTime(700))
      act(() => allow().click())
      expect(await second).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a child’s request that waits behind another session’s under the same id', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    let mine!: Promise<boolean>
    act(() => {
      const store = useToolApprovalRequests.getState()
      void store.requestApproval('call_0', 'write', 's2', undefined, { origin: 'elsewhere' })
      mine = store.requestApproval('call_0', 'write', 's1', undefined, { preview: '+mine', origin: 'worker' })
    })
    const card = await screen.findByTestId('child-approval')
    expect(card.getAttribute('data-origin')).toBe('worker')
    await userEvent.click(within(card).getByRole('button', { name: /allow ?once/i }))
    expect(await mine).toBe(true)
    expect(useToolApprovalRequests.getState().pending.call_0.threadId).toBe('s2')
  })

  it('starts focus on Deny, the answer that changes nothing', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    act(() => {
      void useToolApprovalRequests
        .getState()
        .requestApproval('call_f', 'write', 's1', undefined, { origin: 'worker' })
    })
    const card = await screen.findByTestId('child-approval')
    expect(within(card).getByRole('button', { name: /deny/i })).toHaveFocus()
  })

  it('never pulls focus out of a field the person is typing in', async () => {
    render(
      <>
        <textarea aria-label="composer" />
        <CoworkChildApprovals sessionId="s1" />
      </>
    )
    const composer = screen.getByLabelText('composer')
    composer.focus()
    act(() => {
      void useToolApprovalRequests
        .getState()
        .requestApproval('call_t', 'write', 's1', undefined, { origin: 'worker' })
    })
    await screen.findByTestId('child-approval')
    expect(composer).toHaveFocus()
  })

  it('leaves the conversation’s own requests to their tool cards, and other sessions’ alone', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    act(() => {
      void useToolApprovalRequests.getState().requestApproval('own', 'write', 's1')
      void useToolApprovalRequests
        .getState()
        .requestApproval('other', 'write', 's2', undefined, { origin: 'worker' })
    })
    expect(screen.queryByTestId('child-approval')).toBeNull()
  })

  it('lets a server prompt be refused with a reason the run is told', async () => {
    render(<CoworkChildApprovals sessionId="s1" />)
    let answer!: Promise<boolean>
    act(() => {
      answer = useToolApprovalRequests
        .getState()
        .requestApproval('perm-1', 'write', 's1', undefined, { preview: '+x', origin: 'server', alwaysAsk: true })
    })
    const card = await screen.findByTestId('child-approval')
    await userEvent.click(within(card).getByTestId('approval-deny-reason-toggle'))
    await userEvent.type(within(card).getByTestId('approval-deny-reason'), 'wrong file')
    await userEvent.click(within(card).getByRole('button', { name: /^(deny|tools:toolApproval\.deny)$/i }))
    expect(await answer).toBe(false)
    expect(useToolApprovalRequests.getState().takeRefusalReason('perm-1')).toBe('wrong file')
  })
})
