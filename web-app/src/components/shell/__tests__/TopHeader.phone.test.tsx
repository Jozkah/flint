import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'

const path = vi.hoisted(() => ({ pathname: '/cowork' }))
const leaveSettings = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
  useLocation: () => path,
}))
vi.mock('@/lib/settingsReturn', () => ({ leaveSettings }))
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

import { HeaderSlotProvider, useOwnHeaderMenu, usePhoneSubview } from '../HeaderSlot'
import { TopHeader } from '../TopHeader'
import { useCoworkRun } from '@/hooks/useCoworkRun'

function Page({ menu = false, view = null, onBack = () => {} }: { menu?: boolean; view?: string | null; onBack?: () => void }) {
  useOwnHeaderMenu(menu)
  usePhoneSubview(view, onBack)
  return null
}
const show = (page: React.ReactNode) =>
  render(
    <HeaderSlotProvider>
      <TopHeader />
      {page}
    </HeaderSlotProvider>
  )

beforeEach(() => {
  path.pathname = '/cowork'
  leaveSettings.mockClear()
  useCoworkRun.setState({ runs: {} })
})

describe('the header on a phone', () => {
  it('has one menu: its own, or the page’s in its place', () => {
    const { rerender } = show(<Page />)
    expect(screen.getByTestId('header-more')).toBeInTheDocument()
    rerender(<HeaderSlotProvider><TopHeader /><Page menu /></HeaderSlotProvider>)
    expect(screen.queryByTestId('header-more')).toBeNull()
    rerender(<HeaderSlotProvider><TopHeader /></HeaderSlotProvider>)
    expect(screen.getByTestId('header-more')).toBeInTheDocument()
  })

  it('names a view inside the page and goes back from it', () => {
    const onBack = vi.fn()
    show(<Page view="Output" onBack={onBack} />)
    expect(screen.getByText('Output')).toBeInTheDocument()
    expect(screen.getByTestId('open-navigation')).toHaveClass('max-sm:hidden')
    fireEvent.click(screen.getByTestId('header-back'))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('goes back out of Settings, and names Models itself', () => {
    path.pathname = '/settings/general'
    const { unmount } = show(<Page />)
    // The page's own name gives way to the area's: the section list has it.
    const area = screen.getAllByText('common:settings', { selector: 'nav > span' })
    expect(area.some((e) => e.className.includes('sm:hidden'))).toBe(true)
    fireEvent.click(screen.getByTestId('header-back'))
    expect(leaveSettings).toHaveBeenCalledTimes(1)
    unmount()
    path.pathname = '/settings/providers'
    show(<Page />)
    const named = screen.queryAllByText('common:settings', { selector: 'nav > span' })
    expect(named.some((e) => e.className.includes('sm:hidden'))).toBe(false)
  })

  it('shows the bell only while something waits or runs', () => {
    show(<Page />)
    expect(screen.getByTestId('header-activity')).toHaveClass('max-sm:hidden')
    act(() => useCoworkRun.setState({ runs: { a: {} as never } }))
    expect(screen.getByTestId('header-activity')).not.toHaveClass('max-sm:hidden')
  })
})
