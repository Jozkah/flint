import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => ({
  tauri: false,
  served: false,
  getHardwareInfo: vi.fn(),
  refreshHardwareInfo: vi.fn(),
}))
vi.mock('@/lib/platform/utils', async (original) => ({
  ...(await original<typeof import('@/lib/platform/utils')>()),
  isPlatformTauri: () => h.tauri,
  isServedByFlint: () => h.served,
}))
const hub = {
  hardware: () => ({
    getHardwareInfo: h.getHardwareInfo,
    refreshHardwareInfo: h.refreshHardwareInfo,
  }),
}
vi.mock('@/hooks/useServiceHub', () => ({ useServiceHub: () => hub, getServiceHub: () => hub }))
vi.mock('@/hooks/useMcpToolProgress', () => ({ useMcpToolProgress: () => {} }))
vi.mock('@/hooks/useMcpElicitation', () => ({ useMcpElicitation: () => {} }))
vi.mock('@/hooks/useMailboxPresence', () => ({ useMailboxPresence: () => {} }))
vi.mock('@/hooks/useMailboxDelivery', () => ({ useMailboxDelivery: () => {} }))
vi.mock('@/hooks/useSessionStopRequests', () => ({ useSessionStopRequests: () => {} }))

import { GlobalEventHandler } from '../GlobalEventHandler'
import { useHardware } from '@/hooks/useHardware'

const machine = {
  cpu: { name: 'Ryzen', arch: 'x86_64', core_count: 16, extensions: [], usage: 0 },
  os_type: 'windows',
  os_name: 'Windows 11',
  total_memory: 65216,
  gpus: [],
}

describe('GlobalEventHandler hardware probe', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.tauri = false
    h.served = false
    h.getHardwareInfo.mockResolvedValue(machine)
    useHardware.setState({
      hardwareData: { ...machine, cpu: { ...machine.cpu, arch: '' }, total_memory: 0 },
    })
  })

  it.each(['tauri', 'served'] as const)('measures the machine at startup (%s)', async (where) => {
    h[where] = true
    render(<GlobalEventHandler />)
    await waitFor(() => expect(useHardware.getState().hardwareData.total_memory).toBe(65216))
    expect(useHardware.getState().hardwareData.cpu.arch).toBe('x86_64')
  })

  it('asks nothing in a plain browser, which has no machine to report', async () => {
    render(<GlobalEventHandler />)
    await Promise.resolve()
    expect(h.getHardwareInfo).not.toHaveBeenCalled()
  })

  it('leaves the server\'s GPU detection alone when a browser tab is shown again', async () => {
    h.served = true
    vi.stubGlobal('IS_LINUX', true)
    try {
      render(<GlobalEventHandler />)
      await waitFor(() => expect(h.getHardwareInfo).toHaveBeenCalledTimes(1))
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(h.refreshHardwareInfo).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
