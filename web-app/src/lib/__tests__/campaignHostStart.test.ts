/**
 * What a new page does first about campaigns. The runs of a campaign's tasks
 * live in the page: loading it again ends them, while the app, and with it the
 * record that they are running, goes on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ calls: [] as string[], told: true }))
vi.mock('../campaignApi', async (original) => ({
  ...(await original<typeof import('../campaignApi')>()),
  campaignApi: {
    windowLoaded: vi.fn(async () => {
      h.calls.push('told')
      if (!h.told) throw new Error('no such command')
    }),
    list: vi.fn(async () => {
      h.calls.push('listed')
      return []
    }),
  },
}))

/** The host as a page that was just loaded has it. */
const newPage = async () => {
  vi.resetModules()
  return (await import('../campaignHost')).startCampaignRunner
}
const settled = () => new Promise((r) => setTimeout(r, 0))
const stops: (() => void)[] = []

beforeEach(() => {
  h.calls = []
  h.told = true
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  vi.restoreAllMocks()
})

describe('a task without a pane', () => {
  // Its start was taken back after 15 seconds, "its pane closed", over and over.
  it('is not one whose pane was closed while its page is mounted unseen', async () => {
    const { createRunnerHost } = await import('../campaignHost')
    const { useHostedSessions } = await import('../coworkHosting')
    const host = createRunnerHost()
    expect(host.isShown?.('s1')).toBe(false)
    useHostedSessions.setState({ hidden: { s1: 1 } })
    expect(host.isShown?.('s1')).toBe(true)
    useHostedSessions.setState({ hidden: {} })
  })
})

describe('the pane of a task', () => {
  it('opens beside what the person looks at, and takes the place of another task last seen', async () => {
    const { createRunnerHost } = await import('../campaignHost')
    const { useSplitConversation } = await import('@/hooks/useSplitConversation')
    const { useCoworkSessions } = await import('@/hooks/useCoworkSessions')
    const task = (id: string) => ({ id, campaign: { id: 'c', taskId: id, role: 'task' } })
    useCoworkSessions.setState({ sessions: ['t1', 't2', 't3'].map(task) as never })
    const pane = (id: string) => ({ id: `p-${id}`, kind: 'cowork' as const, refId: id })
    useSplitConversation.setState({ panes: [pane('t1')], sizes: [0.5, 0.5], maxPanes: 3, activePane: 'primary' })
    const host = createRunnerHost()
    expect(host.openPane('t2')).toBe('added')
    expect(useSplitConversation.getState().activePane).toBe('primary')

    // Full, and both show a task that is over. The one that is looked at stays.
    useSplitConversation.setState({ panes: [pane('t1'), pane('old')], activePane: 'p-t1' })
    useCoworkSessions.setState({ sessions: ['t1', 'old', 't3'].map(task) as never })
    expect(host.openPane('t3')).toBe('added')
    const { panes, activePane } = useSplitConversation.getState()
    expect(panes.map((p) => p.refId)).toEqual(['t1', 't3'])
    expect(activePane).toBe('p-t1')
  })
})

describe('a task that found no room at its first start', () => {
  it('has its first message there once when it is started again', async () => {
    const { createRunnerHost } = await import('../campaignHost')
    const { useMessageQueue } = await import('@/stores/message-queue-store')
    const host = createRunnerHost()
    host.enqueueSeed('s1', 'do it')
    host.enqueueSeed('s1', 'do it, and mind the hint')
    expect(useMessageQueue.getState().getQueue('s1').map((m) => m.text)).toEqual([
      'do it, and mind the hint',
    ])
  })
})

describe('the campaigns of a page that was loaded anew', () => {
  it('are told that their page is gone before anything looks at them', async () => {
    const start = await newPage()
    stops.push(start())
    await vi.waitFor(() => expect(h.calls).toEqual(['told', 'listed']))
  })

  it('are told so by each page once, however often its host is mounted', async () => {
    const start = await newPage()
    start()()
    stops.push(start())
    await vi.waitFor(() => expect(h.calls.filter((c) => c === 'listed')).toHaveLength(2))
    expect(h.calls.filter((c) => c === 'told')).toHaveLength(1)

    stops.push((await newPage())())
    await vi.waitFor(() => expect(h.calls.filter((c) => c === 'told')).toHaveLength(2))
  })

  it('are picked up all the same when that cannot be told', async () => {
    h.told = false
    const start = await newPage()
    stops.push(start())
    await vi.waitFor(() => expect(h.calls).toEqual(['told', 'listed']))
    await settled()
  })
})
