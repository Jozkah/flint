import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { AcpAgentsSettings } from '../AcpAgentsSettings'
import { useModelProvider } from '@/hooks/useModelProvider'

describe('AcpAgentsSettings', () => {
  // A selector that returned a new empty list each render looped forever
  // ("Maximum update depth exceeded") when no agent was registered yet.
  it('renders with no agents registered', () => {
    useModelProvider.setState({ providers: [] } as never)
    render(<AcpAgentsSettings />)
    expect(screen.getByText('providers:acp.emptyTitle')).toBeTruthy()
  })
})
