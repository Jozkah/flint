import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) =>
      o ? `${k} ${JSON.stringify(o)}` : k,
  }),
}))

const { open, check, platform } = vi.hoisted(() => ({
  open: vi.fn(),
  check: vi.fn(),
  platform: { tauri: true, served: false },
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({ dialog: () => ({ open }) }),
}))
vi.mock('@/services/customServer', () => ({ checkCustomServer: check }))
vi.mock('@/lib/platform/utils', () => ({
  isPlatformTauri: () => platform.tauri,
  isServedByFlint: () => platform.served,
}))
vi.mock('@/containers/RenderMarkdown', () => ({
  RenderMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}))

import { CustomServerPathTools } from '../CustomServerPathTools'

describe('CustomServerPathTools', () => {
  beforeEach(() => {
    open.mockReset()
    check.mockReset()
    platform.tauri = true
    platform.served = false
  })

  it('sets the path from the file dialog', async () => {
    open.mockResolvedValue('/opt/rdna/llama-server')
    const onPick = vi.fn()
    render(<CustomServerPathTools value="" onPick={onPick} />)
    fireEvent.click(screen.getByTestId('custom-server-browse'))
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledWith('/opt/rdna/llama-server'))
  })

  it('keeps the path when the dialog is cancelled', async () => {
    open.mockResolvedValue(null)
    const onPick = vi.fn()
    render(<CustomServerPathTools value="" onPick={onPick} />)
    fireEvent.click(screen.getByTestId('custom-server-browse'))
    await vi.waitFor(() => expect(open).toHaveBeenCalled())
    expect(onPick).not.toHaveBeenCalled()
  })

  it('cannot check an empty path', () => {
    render(<CustomServerPathTools value="  " onPick={vi.fn()} />)
    expect(screen.getByTestId('custom-server-check')).toBeDisabled()
  })

  it('shows the build and the GPUs the binary found', async () => {
    check.mockResolvedValue({
      path: '/opt/rdna/llama-server',
      buildNumber: 12921,
      commit: '08dc1cea9',
      builtWith: 'Clang 19 for x86_64-pc-linux-gnu',
      devices: [{ id: 'ROCm0', name: 'AMD Radeon RX 7900 XTX', mem: 24560, free: 24000 }],
      devicesError: null,
    })
    render(<CustomServerPathTools value="/opt/rdna/llama-server" onPick={vi.fn()} />)
    fireEvent.click(screen.getByTestId('custom-server-check'))
    const result = await screen.findByTestId('custom-server-result')
    expect(check).toHaveBeenCalledWith('/opt/rdna/llama-server')
    expect(result.textContent).toContain('"build":12921')
    expect(result.textContent).toContain('ROCm0 AMD Radeon RX 7900 XTX')
  })

  it('says when the build sees no GPU', async () => {
    check.mockResolvedValue({
      path: '/x', buildNumber: 1, commit: 'a', builtWith: null, devices: [], devicesError: null,
    })
    render(<CustomServerPathTools value="/x" onPick={vi.fn()} />)
    fireEvent.click(screen.getByTestId('custom-server-check'))
    expect((await screen.findByTestId('custom-server-result')).textContent).toContain(
      'engineSettings:_ui.customServerNoDevices'
    )
  })

  it('shows why a check failed', async () => {
    check.mockRejectedValue(new Error('This file did not report a llama.cpp version'))
    render(<CustomServerPathTools value="/bin/ls" onPick={vi.fn()} />)
    fireEvent.click(screen.getByTestId('custom-server-check'))
    expect((await screen.findByTestId('custom-server-error')).textContent).toContain(
      'did not report a llama.cpp version'
    )
  })

  it('renders nothing off the desktop app', () => {
    platform.served = true
    const { container } = render(<CustomServerPathTools value="" onPick={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })
})
