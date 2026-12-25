import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/cowork' }),
}))
vi.mock('@/components/shell/nav-kit', () => ({
  useShellNav: () => ({ open: false, toggle: vi.fn(), isMobile: true, setOpenMobile: vi.fn() }),
}))
vi.mock('@/components/shell/HeaderLiveChips', () => ({ HeaderLiveChips: () => null }))
vi.mock('@/hooks/useLeaveGuard', () => ({ useLeaveGuard: () => {} }))
vi.mock('@/hooks/useHeldMail', () => ({ useHeldMailSummary: () => [] }))
vi.mock('@/containers/rooms/roomsBindings', () => ({ useRoomsState: () => ({ summaries: [] }) }))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  i18n: { t: (k: string) => k },
}))

import { TopHeader } from '../TopHeader'

// A long chat title used to push the page's own controls (split, export,
// details, or More on a phone) out of the header at any width: the slot was a
// size container, whose contents count for nothing in its own minimum width.
describe('TopHeader page slot', () => {
  it('keeps the width its controls need, so the title gives way instead', () => {
    render(<TopHeader />)
    const slot = screen.getByTestId('header-slot')
    expect(slot).toHaveClass('min-w-min')
    expect(slot.className).not.toMatch(/@container/)
    expect(screen.getByTestId('context-bar').className).toContain('@container/bar')
    expect(screen.getByTestId('breadcrumb-current')).toHaveClass('truncate')
  })
})
