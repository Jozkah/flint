import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', async () => await import('@/test/englishI18n'))
vi.mock('@/lib/proposals', () => ({
  listProposals: vi.fn(async () => [
    { id: 'p1', scope: { worktree: 'C:\\copies\\c1', project: '\\\\?\\C:\\work\\tides' } },
  ]),
}))
vi.mock('@/containers/CoworkProposalReview', () => ({
  CoworkProposalReview: (p: { worktree: { path: string; sourceRoot: string } }) => (
    <p>{`${p.worktree.path} goes to ${p.worktree.sourceRoot}`}</p>
  ),
}))

import { CampaignProposalPanel } from '../ProposalPanel'

it.each([
  ['', 'as the person knows it, not as Windows spells it out'],
  ['\\packages\\kit', 'that the changes go to, where the campaign is on a part of it'],
])('names the folder (campaign in "%s") %s', async (part) => {
  const campaign = { id: 'c1', proposalId: 'p1', sourceRoot: `C:\\work\\tides${part}` }
  render(<CampaignProposalPanel campaign={campaign as never} />)
  expect(await screen.findByText('C:\\copies\\c1 goes to C:\\work\\tides')).toBeInTheDocument()
})
