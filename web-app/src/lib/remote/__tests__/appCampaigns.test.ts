import { describe, expect, it, vi } from 'vitest'

const { list } = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('@/lib/campaignApi', () => ({ campaignApi: { list } }))
vi.mock('@/lib/campaignHost', () => ({ createLiveBoardActions: vi.fn() }))
vi.mock('@/hooks/useCampaigns', () => ({
  settleProposals: async (all: unknown) => all,
  useCampaignStore: { getState: () => ({ refresh: vi.fn() }) },
}))

import { appCampaigns } from '../appCampaigns'

describe('a campaign on the phone', () => {
  it('shows a long finding with its end, where the defect stands', async () => {
    const detail = `verification FAIL: - first ${'- met.\n'.repeat(500)}- the last tide is lost`
    list.mockResolvedValue([
      {
        id: 'c1',
        title: 'Tides',
        status: 'running',
        coordinatorSession: 's',
        updatedAt: '',
        limits: { maxParallel: 1 },
        tasks: [{ id: 'a', title: 'A', status: 'failed', dependsOn: [], attempt: 1, tokensUsed: 0, detail }],
      },
    ])
    const told = (await appCampaigns.list())[0].tasks[0].detail
    expect(told).toMatch(/^verification FAIL: - first/)
    expect(told).toMatch(/- the last tide is lost$/)
    expect(told.length).toBeLessThan(700)
  })
})
