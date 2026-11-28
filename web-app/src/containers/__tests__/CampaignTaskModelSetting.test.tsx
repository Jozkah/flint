import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/lib/backendStorage', () => ({
  backendStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { CampaignTaskModelSetting } from '../CampaignSettings'
import { useCampaignSettings } from '@/hooks/useCampaignSettings'
import { useModelProvider } from '@/hooks/useModelProvider'

describe('CampaignTaskModelSetting', () => {
  beforeEach(() => {
    useCampaignSettings.setState({ taskModel: '' })
    useModelProvider.setState({
      providers: [
        {
          provider: 'acp',
          active: true,
          settings: [],
          models: [{ id: 'claude-code', name: 'Claude Code', displayName: 'Claude Code · Sonnet' }],
        },
      ],
    } as never)
  })

  it('offers the campaign model and each agent, and saves the choice', () => {
    render(<CampaignTaskModelSetting />)
    const select = screen.getByTestId('campaign-task-model') as HTMLSelectElement
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['', 'settings:campaigns.taskModelSame'],
      ['acp/claude-code', 'Claude Code · Sonnet'],
    ])
    fireEvent.change(select, { target: { value: 'acp/claude-code' } })
    expect(useCampaignSettings.getState().taskModel).toBe('acp/claude-code')
  })

  it('shows a removed agent as the campaign model', () => {
    useCampaignSettings.setState({ taskModel: 'acp/gone' })
    render(<CampaignTaskModelSetting />)
    expect((screen.getByTestId('campaign-task-model') as HTMLSelectElement).value).toBe('')
  })
})
