import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))

import { TaskRow } from '../TaskRow'
import type { CampaignTask } from '@/lib/campaignModel'
import type { ToolActivityItem } from '@/lib/toolActivity'

const task = (over: Partial<CampaignTask>): CampaignTask => ({
  id: 'a',
  title: 'Add highWater',
  brief: 'do it',
  acceptance: [],
  paths: [],
  dependsOn: [],
  status: 'failed',
  attempt: 1,
  tokensUsed: 0,
  detail: '',
  sessionId: 'sess-a',
  ...over,
})

/** The session wrote a file and, on the way, ran one command that failed. */
const recorded = [
  { tool: 'write', summary: 'tides.js', phase: 'succeeded', requested_at_ms: 1 },
  {
    tool: 'bash',
    summary: 'node tides.js',
    phase: 'failed',
    exit_code: 1,
    output: 'old trouble, long since corrected',
    requested_at_ms: 2,
  },
] as unknown as ToolActivityItem[]

const show = async (over: Partial<CampaignTask>) => {
  const one = task(over)
  render(
    <ul>
      <TaskRow
        campaignId="c1"
        task={one}
        all={[one]}
        recordedFiles={1}
        onAction={vi.fn()}
        loadSummary={async () => ({ files: [], added: 0, removed: 0 }) as never}
        loadActivity={async () => recorded}
      />
    </ul>
  )
  await screen.findByTestId('campaign-stuck-a')
  // The recorded steps are in once the story counts them.
  await vi.waitFor(() =>
    expect(screen.getByTestId('campaign-error-a').textContent).not.toBe('')
  )
  await new Promise((done) => setTimeout(done, 0))
  return {
    reason: screen.getByTestId('campaign-error-a').textContent,
    story: screen.getByTestId('campaign-task-story-a').textContent,
  }
}

describe('why a task did not work out', () => {
  // Seen live: the card blamed a command that had failed on the way, while the
  // task had finished and its check had said what was missing.
  it.each(['PARTIAL', 'FAIL'] as const)(
    'is what the check found, once a check said %s',
    async (verdict) => {
      const { reason, story } = await show({
        verdict,
        detail: `verification ${verdict}: - The last tide of the day is lost.`,
      })
      expect(reason).toBe('- The last tide of the day is lost.')
      expect(story).toContain('It did not pass the check.')
      expect(story).not.toContain('command failed')
    }
  )

  it('is the command that failed, where the run itself broke off', async () => {
    const { reason, story } = await show({ detail: 'run ended: error' })
    expect(reason).toBe('old trouble, long since corrected')
    expect(story).toContain('command failed')
  })

  it('is what kept it from starting, where it could not be started', async () => {
    // Behind it stands what the next try is to be told. That is not for here.
    const { reason, story } = await show({
      status: 'blocked',
      detail: 'worktree: disk full\n\nhint: use reduce\n\nverification FAIL: the last tide is lost',
    })
    expect(reason).toBe('worktree: disk full')
    expect(story).toContain('It could not be started.')
  })
})

describe('a task that could not be started', () => {
  it('can be tried again or skipped', async () => {
    const onAction = vi.fn()
    const one = task({ status: 'blocked', sessionId: null, detail: 'worktree: disk full' })
    render(
      <ul>
        <TaskRow campaignId="c1" task={one} all={[one]} recordedFiles={0} onAction={onAction} />
      </ul>
    )
    expect(screen.getByTestId('campaign-task-word-a')).toHaveTextContent('Could not start')
    const box = screen.getByTestId('campaign-stuck-a')
    expect(box).toHaveTextContent('Try again.')
    // Nothing went wrong with the work, so no other way to do it is asked for.
    expect(within(box).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(box).getByRole('button', { name: 'Retry' }))
    expect(onAction).toHaveBeenLastCalledWith('retry', one, undefined)
    fireEvent.click(within(box).getByRole('button', { name: 'Skip' }))
    expect(onAction).toHaveBeenLastCalledWith('skip', one)
  })
})
