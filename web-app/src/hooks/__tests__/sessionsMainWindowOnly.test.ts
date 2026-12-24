/**
 * Sessions run in the main window. The logs and the system monitor open
 * windows of their own that load the same app: one that takes part as well sees
 * none of the runs, takes them for lost, and starts a campaign's tasks again
 * beside the ones that are running.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const h = vi.hoisted(() => ({
  window: 'main',
  started: [] as string[],
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: h.window }),
}))
vi.mock('@/lib/platform/utils', async (original) => ({
  ...(await original<typeof import('@/lib/platform/utils')>()),
  isPlatformTauri: () => true,
}))
vi.mock('@/lib/campaignHost', () => ({
  startCampaignRunner: () => {
    h.started.push('campaigns')
    return () => {}
  },
}))
vi.mock('@/lib/mailboxDelivery', () => ({
  getMailboxDelivery: () => ({
    start: () => {
      h.started.push('mail')
      return () => {}
    },
    sweep: async () => {},
    onEvent: async () => {},
  }),
}))
vi.mock('@/lib/mailboxPresence', () => ({
  createPresenceSync: () => ({
    start: () => {
      h.started.push('presence')
      return () => {}
    },
  }),
}))
vi.mock('@/lib/sessionStopListener', () => ({
  getStopListener: () => ({ onEvent: async () => 'applied' }),
}))
vi.mock('@/hooks/useServiceHub', () => {
  const hub = {
    events: () => ({
      listen: async (name: string) => {
        h.started.push(name)
        return () => {}
      },
    }),
  }
  return { useServiceHub: () => hub }
})

import { useMailboxDelivery } from '../useMailboxDelivery'
import { useMailboxPresence } from '../useMailboxPresence'
import { useSessionStopRequests } from '../useSessionStopRequests'

const openWindow = (label: string) => {
  h.window = label
  renderHook(() => {
    useMailboxPresence()
    useMailboxDelivery()
    useSessionStopRequests()
  })
  return [...h.started].sort()
}

beforeEach(() => {
  h.started = []
})

describe('what belongs to the sessions', () => {
  it('runs in the main window', () => {
    expect(openWindow('main')).toEqual([
      'agent-mailbox-updated',
      'agent-session-stop-requested',
      'campaigns',
      'mail',
      'presence',
    ])
  })

  it.each(['logs-app-window', 'logs-window-local-api-server', 'system-monitor-window'])(
    'stays out of %s',
    (label) => {
      expect(openWindow(label)).toEqual([])
    }
  )
})
