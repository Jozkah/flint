import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) =>
      opts ? `${k} ${Object.values(opts).join(' ')}` : k,
  }),
}))

import { CoworkBudgetNotice } from '../CoworkBudgetNotice'
import { CoworkRunNotice } from '../CoworkRunNotice'

describe('CoworkBudgetNotice', () => {
  it('offers Keep going when the step cap is hit', async () => {
    const onContinue = vi.fn()
    render(
      <CoworkBudgetNotice kind="steps" max={100} onContinue={onContinue} />
    )
    expect(
      screen.getByText('common:budget.stoppedSteps 100')
    ).toBeInTheDocument()
    await userEvent.click(screen.getByText('common:budget.keepGoing'))
    expect(onContinue).toHaveBeenCalled()
  })

  it('offers Compact and New session when the token budget is hit', async () => {
    const onCompact = vi.fn()
    const onNewSession = vi.fn()
    render(
      <CoworkBudgetNotice
        kind="tokens"
        onCompact={onCompact}
        onNewSession={onNewSession}
      />
    )
    await userEvent.click(screen.getByText('common:budget.compact'))
    expect(onCompact).toHaveBeenCalled()
    await userEvent.click(screen.getByText('common:budget.newSession'))
    expect(onNewSession).toHaveBeenCalled()
  })

  it('names the context window, not a budget, when the request would not fit', () => {
    render(
      <CoworkBudgetNotice
        kind="tokens"
        cause="window"
        detail="the request needs about 67,578 tokens and the window is 32,768"
        onNewSession={vi.fn()}
      />
    )
    expect(screen.getByText(/common:budget\.stoppedWindow/)).toHaveTextContent(
      'the window is 32,768'
    )
    expect(screen.queryByText(/stoppedTokens/)).toBeNull()
    // No compaction to run: no button pretending there is one.
    expect(screen.queryByText('common:budget.compact')).toBeNull()
  })

  // Neither compacting nor a new session makes room when the tools alone fill
  // the window of a model Flint runs itself.
  it('offers a larger context where Flint sets it', async () => {
    const onGrowContext = vi.fn()
    render(
      <CoworkBudgetNotice
        kind="tokens"
        cause="window"
        detail="d"
        onGrowContext={onGrowContext}
        onNewSession={vi.fn()}
      />
    )
    await userEvent.click(
      screen.getByText('common:outOfContextError.increaseContextSize')
    )
    expect(onGrowContext).toHaveBeenCalled()
  })

  it('offers it for a run that ended because nothing would fit, too', async () => {
    const onGrowContext = vi.fn()
    render(
      <CoworkRunNotice
        kind="error"
        message="The estimated request exceeds the available context size."
        onRetry={vi.fn()}
        onGrowContext={onGrowContext}
      />
    )
    await userEvent.click(
      screen.getByText('common:outOfContextError.increaseContextSize')
    )
    expect(onGrowContext).toHaveBeenCalled()
  })

  // Routine, not a failure: a destructive/red treatment would teach users to
  // ignore the notices that do matter.
  it('is a status, not an alert', () => {
    render(<CoworkBudgetNotice kind="steps" max={30} onContinue={vi.fn()} />)
    const el = screen.getByTestId('cowork-budget-notice')
    expect(el).toHaveAttribute('role', 'status')
    expect(el.className).not.toMatch(/destructive|text-red/)
  })
})
