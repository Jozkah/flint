import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import { CoworkRunNotice } from '../CoworkRunNotice'

describe('CoworkRunNotice', () => {
  // A stop is something the user just did: no colour and no alert role, only
  // the way to go on.
  it('states a stop quietly, and offers to continue', async () => {
    const onContinue = vi.fn()
    render(<CoworkRunNotice kind="stopped" onContinue={onContinue} />)
    expect(screen.getByRole('status')).toHaveTextContent('common:run.stopped')
    await userEvent.click(screen.getByRole('button', { name: 'common:run.interruptedContinue' }))
    expect(onContinue).toHaveBeenCalledOnce()
  })

  it('shows the provider’s own message rather than a generic one', () => {
    render(
      <CoworkRunNotice
        kind="error"
        message="error sending request for url"
        onRetry={vi.fn()}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent(
      'error sending request for url'
    )
  })

  it('falls back to its own wording when the failure has none', () => {
    render(<CoworkRunNotice kind="error" message="   " onRetry={vi.fn()} />)
    expect(screen.getByRole('alert')).toHaveTextContent('common:run.failed')
  })

  it('offers a retry', async () => {
    const onRetry = vi.fn()
    render(<CoworkRunNotice kind="error" onRetry={onRetry} />)
    await userEvent.click(screen.getByRole('button'))
    expect(onRetry).toHaveBeenCalledOnce()
  })
})
