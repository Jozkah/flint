import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useToolApprovalRequests } from '../useToolApprovalRequests'
import { migrateToolApproval, useToolApproval } from '../useToolApproval'

vi.mock('@/constants/localStorage', () => ({
  localStorageKey: { toolApproval: 'tool-approval-settings' },
}))
vi.mock('zustand/middleware', () => ({
  persist: (fn: any) => fn,
  createJSONStorage: () => ({
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  }),
}))

const FS = { serverFingerprint: 'sha256:fs' }

describe('a chat permission mode', () => {
  beforeEach(() => {
    useToolApprovalRequests.setState({
      pending: {},
      queued: {},
      approvedFingerprints: {},
      bypassedCalls: {},
    })
    useToolApproval.setState({
      approvedTools: {},
      approvedMcpTools: {},
      approvedServers: [],
      approvedToolsGlobal: [],
      approvedSimilarCalls: [],
      invalidatedServers: [],
      allowAllMCPPermissions: false,
      permissionMode: 'ask',
      threadPermissionModes: {},
    })
  })

  const ask = (id: string, tool: string, thread: string) =>
    useToolApprovalRequests
      .getState()
      .requestApproval(id, tool, thread, 'filesystem', FS)

  it('runs read-only filesystem calls without a card in an auto chat only', async () => {
    useToolApproval.getState().setThreadPermissionMode('auto', 'auto-approve')

    await expect(ask('r1', 'read_text_file', 'auto')).resolves.toBe(true)
    await expect(ask('r2', 'list_directory', 'auto')).resolves.toBe(true)

    // The same call in another chat still follows the default (ask).
    void ask('r3', 'read_text_file', 'other')
    await vi.waitFor(() =>
      expect(useToolApprovalRequests.getState().pending['r3']).toBeDefined()
    )
  })

  it('still asks for a writing MCP tool in an auto chat', async () => {
    useToolApproval.getState().setThreadPermissionMode('auto', 'auto-approve')
    void ask('w1', 'write_file', 'auto')
    await vi.waitFor(() =>
      expect(useToolApprovalRequests.getState().pending['w1']).toBeDefined()
    )
  })

  it('runs everything in a bypass chat while the default asks', async () => {
    useToolApproval.getState().setThreadPermissionMode('b', 'bypass')
    await expect(ask('w2', 'write_file', 'b')).resolves.toBe(true)
    expect(useToolApprovalRequests.getState().bypassedCalls['w2']).toBe(true)
  })

  it('can ask in one chat while the default is bypass', async () => {
    useToolApproval.setState({ permissionMode: 'bypass' })
    useToolApproval.getState().setThreadPermissionMode('careful', 'ask')
    void ask('c1', 'read_text_file', 'careful')
    await vi.waitFor(() =>
      expect(useToolApprovalRequests.getState().pending['c1']).toBeDefined()
    )
    // Back to the default: that chat bypasses again.
    useToolApproval.getState().setThreadPermissionMode('careful', null)
    await expect(ask('c2', 'read_text_file', 'careful')).resolves.toBe(true)
  })

  it('answers the cards already waiting when the chat switches mode', async () => {
    const read = ask('p1', 'read_text_file', 't')
    const write = ask('p2', 'write_file', 't')
    const elsewhere = ask('p3', 'read_text_file', 'u')
    await vi.waitFor(() =>
      expect(Object.keys(useToolApprovalRequests.getState().pending)).toHaveLength(3)
    )

    useToolApproval.getState().setThreadPermissionMode('t', 'auto-approve')
    useToolApprovalRequests.getState().applyModeToPending('t')
    await expect(read).resolves.toBe(true)
    const left = useToolApprovalRequests.getState().pending
    expect(left['p1']).toBeUndefined()
    expect(left['p2']).toBeDefined()
    expect(left['p3']).toBeDefined()

    useToolApproval.getState().setThreadPermissionMode('t', 'bypass')
    useToolApprovalRequests.getState().applyModeToPending('t')
    await expect(write).resolves.toBe(true)
    expect(useToolApprovalRequests.getState().pending['p3']).toBeDefined()

    useToolApprovalRequests.getState().resolveApproval('p3', 'deny')
    await expect(elsewhere).resolves.toBe(false)
  })

  it('forgets the mode when the chat is deleted', () => {
    useToolApproval.getState().setThreadPermissionMode('gone', 'auto-approve')
    useToolApproval.getState().revokeThread('gone')
    expect(useToolApproval.getState().threadPermissionModes).toEqual({})
    expect(useToolApproval.getState().permissionModeFor('gone')).toBe('ask')
  })

  it('does not restore a chat Bypass from disk', () => {
    const restored = migrateToolApproval(
      { threadPermissionModes: { a: 'auto-approve', b: 'bypass', c: 'junk' } },
      2
    )
    expect(restored.threadPermissionModes).toEqual({ a: 'auto-approve' })
  })
})
