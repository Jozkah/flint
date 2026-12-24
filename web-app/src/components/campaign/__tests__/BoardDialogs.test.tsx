import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))

import { BoardDialogs, type BoardPanel } from '../BoardDialogs'

const task = { id: 't1', title: 'Task one', sessionId: 's1' } as never

const setup = (panel: BoardPanel, over: Record<string, unknown> = {}) => {
  const actions = {
    sendNote: vi.fn(),
    finalize: vi.fn(),
    proposeAnyway: vi.fn(),
    skipCascade: vi.fn(),
    releaseDependants: vi.fn(),
    cancel: vi.fn(),
  }
  const run = vi.fn(async (work: () => Promise<unknown>) => {
    await work()
  })
  const onClose = vi.fn()
  const onPrimary = vi.fn()
  const board = (panel: BoardPanel) => (
    <BoardDialogs
      panel={panel}
      onClose={onClose}
      campaign={{ id: 'c1', title: 'Ship it', tasks: [] }}
      actions={actions as never}
      busy={false}
      run={run}
      note="hello"
      onNoteChange={vi.fn()}
      activity={{}}
      primary={'pause' as never}
      onPrimary={onPrimary}
      {...over}
    />
  )
  const { rerender } = render(board(panel))
  return { actions, run, onClose, onPrimary, close: () => rerender(board(null)) }
}

describe('BoardDialogs', () => {
  it('renders nothing while no panel is open', () => {
    setup(null)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('sends the note for the task and closes', async () => {
    const { actions, onClose } = setup({ kind: 'note', task })
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onClose).toHaveBeenCalled()
    expect(actions.sendNote).toHaveBeenCalledWith('c1', 't1', 'hello')
  })

  it('does not send an empty note', () => {
    setup({ kind: 'note', task }, { note: '  ' })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('skips with cascade or release, naming the task', async () => {
    const a = setup({ kind: 'skipConfirm', task, count: 2 })
    await userEvent.click(screen.getByTestId('campaign-skip-cascade'))
    expect(a.actions.skipCascade).toHaveBeenCalledWith('c1', 't1')
    await userEvent.click(screen.getByTestId('campaign-skip-release'))
    expect(a.actions.releaseDependants).toHaveBeenCalledWith('c1', 't1')
  })

  it('confirms a cancel', async () => {
    const { actions } = setup({ kind: 'cancel' })
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(actions.cancel).toHaveBeenCalledWith('c1')
  })

  it('finalizes from the review dialog', async () => {
    const { actions } = setup({ kind: 'review', command: 'npm test' })
    expect(screen.getByText(/npm test/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /review/i }))
    expect(actions.finalize).toHaveBeenCalledWith('c1')
  })

  it('does not say that nothing will be tested while the review dialog fades out', () => {
    const css = document.head.appendChild(document.createElement('style'))
    css.textContent = '[data-state="closed"] { animation-name: fade }'
    const { close } = setup({ kind: 'review', command: 'npm test' })
    close()
    expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed')
    expect(screen.queryByText(/will not be built or tested/)).toBeNull()
    css.remove()
  })

  it('takes the work as it is after a failed final check, without running it again', async () => {
    const { actions, onPrimary, onClose } = setup(
      { kind: 'changes', gateFailed: true },
      { primary: 'review' }
    )
    await userEvent.click(screen.getByRole('button', { name: 'Create the proposal anyway' }))
    expect(onClose).toHaveBeenCalled()
    expect(actions.proposeAnyway).toHaveBeenCalledWith('c1')
    // That way leads to the check that just failed.
    expect(onPrimary).not.toHaveBeenCalled()
  })

  it('goes on to the final check where it has not failed', async () => {
    const { actions, onPrimary } = setup({ kind: 'changes' }, { primary: 'review' })
    await userEvent.click(screen.getByRole('button', { name: 'Build and test, then review' }))
    expect(onPrimary).toHaveBeenCalled()
    expect(actions.proposeAnyway).not.toHaveBeenCalled()
  })

  it('shows handoff text', () => {
    setup({ kind: 'handoff', task, text: 'the handoff body' })
    expect(screen.getByText('the handoff body')).toBeInTheDocument()
  })
})
