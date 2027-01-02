import { describe, it, expect, vi, beforeEach } from 'vitest'

// `invoke` stands in for the agent-tools access_* commands.
const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}))

import {
  ACCESS_REQUEST_TIMEOUT_MS,
  runAccessRequest,
  useAccessRequests,
} from '../accessRequests'
import { useToolApproval } from '@/hooks/useToolApproval'

const PREPARED = {
  status: 'ok',
  display: 'D:\\projects\\notes',
  isDir: true,
  mode: 'read',
  requested: 'D:\\projects\\notes',
  resolvedDiffers: false,
}

function backend(overrides: Record<string, (args: any) => unknown> = {}) {
  invoke.mockImplementation((cmd: string, args: any) => {
    const name = cmd.replace('plugin:agent-tools|', '')
    if (overrides[name]) return Promise.resolve(overrides[name](args))
    switch (name) {
      case 'access_prepare':
        return Promise.resolve({ ...PREPARED, mode: args.accessMode })
      case 'access_grant':
        return Promise.resolve({
          id: 'acc-1',
          session: args.sessionId,
          path: args.path,
          display: args.path,
          isDir: true,
          mode: args.accessMode,
          reason: args.reason,
          grantedAt: 1,
          expiresAt: args.persistent ? null : 2,
          persistent: args.persistent,
        })
      default:
        return Promise.resolve(undefined)
    }
  })
}

const opts = { dataFolder: 'C:/data' }
const calls = (name: string) =>
  invoke.mock.calls.filter(([c]) => c === `plugin:agent-tools|${name}`)

/** Answer the head of the queue once it appears. */
async function answerNext(decision: 'session' | 'always' | 'deny') {
  await vi.waitFor(() => {
    expect(useAccessRequests.getState().queue.length).toBeGreaterThan(0)
  })
  const head = useAccessRequests.getState().queue[0]
  useAccessRequests.getState().answer(head.id, decision)
  return head
}

describe('runAccessRequest', () => {
  let detach: () => void
  beforeEach(() => {
    useToolApproval.setState({ permissionMode: 'ask' })
    invoke.mockReset()
    backend()
    useAccessRequests.setState({ queue: [], presenters: 0 })
    detach = useAccessRequests.getState().attachPresenter()
  })

  it('grants a prepared path without a prompt in bypass mode', async () => {
    useToolApproval.setState({ permissionMode: 'bypass' })
    const out = JSON.parse(
      await runAccessRequest(
        { path: 'D:\\projects\\notes', reason: 'read notes' },
        't1',
        opts
      )
    )
    expect(out.status).toBe('granted')
    expect(useAccessRequests.getState().queue).toHaveLength(0)
    expect(calls('access_grant')).toHaveLength(1)
  })

  it('uses Cowork bypass even when global approval mode asks', async () => {
    const out = JSON.parse(
      await runAccessRequest(
        { path: 'D:\\projects\\notes', reason: 'read notes' },
        't1',
        { ...opts, bypass: true }
      )
    )
    expect(out.status).toBe('granted')
    expect(useAccessRequests.getState().queue).toHaveLength(0)
  })

  // Attached to one project, a run was given another one to change, unasked.
  it('asks in bypass mode before a change outside the attached folders', async () => {
    const at = (display: string) =>
      backend({ access_prepare: (a) => ({ ...PREPARED, mode: a.accessMode, display }) })
    const ask = (path: string, access_mode: string) =>
      runAccessRequest({ path, reason: 'r', access_mode }, 't1', {
        ...opts,
        bypass: true,
        folders: ['G:\\Coding\\face it', 'D:\\shared'],
      })

    at('G:\\Samples\\mimic')
    const run = ask('G:\\Samples\\mimic', 'write')
    await answerNext('deny')
    expect(JSON.parse(await run).status).toBe('denied')
    expect(calls('access_grant')).toHaveLength(0)

    // Reading there, and every attached folder, are as before.
    expect(JSON.parse(await ask('G:\\Samples\\mimic', 'read')).status).toBe('granted')
    at('G:\\Coding\\face it\\src')
    expect(JSON.parse(await ask('G:\\Coding\\face it\\src', 'write')).status).toBe('granted')
    at('D:\\shared\\docs')
    expect(JSON.parse(await ask('D:\\shared\\docs', 'write')).status).toBe('granted')
  })

  it('shows the resolved scope, grants for the session on approval, and tells the model to retry', async () => {
    const run = runAccessRequest(
      { path: 'D:\\projects\\notes', reason: 'read the todo list' },
      't1',
      opts
    )
    const head = await answerNext('session')
    expect(head.prepared.display).toBe('D:\\projects\\notes')
    expect(head.reason).toBe('read the todo list')
    const out = JSON.parse(await run)
    expect(out.status).toBe('granted')
    expect(out.scope).toBe('this conversation')
    expect(out.next).toMatch(/Retry the call/)
    expect(calls('access_grant')[0][1]).toMatchObject({
      sessionId: 't1',
      accessMode: 'read',
      persistent: false,
      // What was shown, never the model's spelling.
      path: 'D:\\projects\\notes',
    })
  })

  // Discord report: granted a folder, the model called a filesystem MCP
  // server on it, was refused, and concluded the grant had not worked.
  it('tells the model which tools a grant reaches, and that MCP servers are not among them', async () => {
    useToolApproval.setState({ permissionMode: 'bypass' })
    const out = JSON.parse(
      await runAccessRequest({ path: 'D:\\projects\\notes', reason: 'r' }, 't1', opts)
    )
    expect(out.tools).toMatch(/read, ls, glob, grep, bash/)
    expect(out.tools).toMatch(/MCP servers[^.]*cannot/)
    expect(out.requested).toBeUndefined()
  })

  it('names the real folder when the request was a link, for the shell', async () => {
    useToolApproval.setState({ permissionMode: 'bypass' })
    backend({
      access_prepare: (a) => ({
        ...PREPARED,
        mode: a.accessMode,
        display: '/var/mnt/disk/Music/album',
        requested: '/home/u/Music/album',
        resolvedDiffers: true,
      }),
    })
    const out = JSON.parse(
      await runAccessRequest({ path: '/home/u/Music/album', reason: 'r' }, 't1', opts)
    )
    expect(out.path).toBe('/var/mnt/disk/Music/album')
    expect(out.requested).toBe('/home/u/Music/album')
    expect(out.next).toMatch(
      /\/home\/u\/Music\/album is a link to \/var\/mnt\/disk\/Music\/album: in the shell use \/var\/mnt\/disk\/Music\/album/
    )
    // The grant is made on the path shown, never the link's spelling.
    expect(calls('access_grant')[0][1].path).toBe('/var/mnt/disk/Music/album')
  })

  it('sends who asked with every audited step', async () => {
    const audit = { run: 'r1', call: 'c1', agent: 'main', project: 'D:\\repo' }
    const run = runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', {
      ...opts,
      audit,
    })
    await answerNext('session')
    await run
    expect(calls('access_prepare')[0][1]).toMatchObject({ audit })
    expect(calls('access_grant')[0][1]).toMatchObject({ audit })
  })

  it('gives up on an unanswered request and tells the model to continue', async () => {
    vi.useFakeTimers()
    try {
      const run = runAccessRequest({ path: 'D:/p', reason: 'r' }, 't1', opts)
      await vi.waitFor(() => {
        expect(useAccessRequests.getState().queue).toHaveLength(1)
      })
      await vi.advanceTimersByTimeAsync(ACCESS_REQUEST_TIMEOUT_MS)
      const out = JSON.parse(await run)
      expect(out.status).toBe('timed_out')
      expect(out.message).toBe(
        'The access request timed out without an answer; continue without it.'
      )
      expect(useAccessRequests.getState().queue).toHaveLength(0)
      expect(calls('access_grant')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts a queued request clock only when it reaches the head', async () => {
    vi.useFakeTimers()
    try {
      const first = runAccessRequest({ path: 'D:/a', reason: 'r' }, 't1', opts)
      await vi.waitFor(() => {
        expect(useAccessRequests.getState().queue).toHaveLength(1)
      })
      const second = runAccessRequest({ path: 'D:/b', reason: 'r' }, 't2', opts)
      await vi.waitFor(() => {
        expect(useAccessRequests.getState().queue).toHaveLength(2)
      })
      await vi.advanceTimersByTimeAsync(ACCESS_REQUEST_TIMEOUT_MS - 60_000)
      await answerNext('session')
      expect(JSON.parse(await first).status).toBe('granted')
      // The second request has waited almost the full timeout behind the
      // first, but its own clock only just started.
      await vi.advanceTimersByTimeAsync(ACCESS_REQUEST_TIMEOUT_MS - 60_000)
      expect(useAccessRequests.getState().queue).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(JSON.parse(await second).status).toBe('timed_out')
      expect(useAccessRequests.getState().queue).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('an answer before the timeout stands', async () => {
    vi.useFakeTimers()
    try {
      const run = runAccessRequest({ path: 'D:/p', reason: 'r' }, 't1', opts)
      await answerNext('session')
      expect(JSON.parse(await run).status).toBe('granted')
      await vi.advanceTimersByTimeAsync(ACCESS_REQUEST_TIMEOUT_MS)
      expect(calls('access_record_decision')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a grant only when the user explicitly chooses always', async () => {
    const run = runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', opts)
    await answerNext('always')
    expect(JSON.parse(await run).scope).toBe('kept until revoked')
    expect(calls('access_grant')[0][1].persistent).toBe(true)
  })

  it('returns a structured denial that tells the model not to ask again', async () => {
    const run = runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', opts)
    await answerNext('deny')
    const out = JSON.parse(await run)
    expect(out.status).toBe('denied')
    expect(out.next).toMatch(/Do not request this path again/)
    expect(out.next).toMatch(/paste or attach/)
    expect(calls('access_grant')).toHaveLength(0)
    expect(calls('access_record_decision')[0][1].decision).toBe('denied')
  })

  it('does not prompt for a path the backend refuses', async () => {
    backend({
      access_prepare: () => ({
        status: 'refused',
        code: 'home_directory',
        message: 'too broad',
        modelResult: '{"status":"refused","code":"home_directory"}',
      }),
    })
    const out = JSON.parse(
      await runAccessRequest({ path: 'C:\\Users\\me', reason: 'r' }, 't1', opts)
    )
    expect(out).toEqual({ status: 'refused', code: 'home_directory' })
    expect(useAccessRequests.getState().queue).toHaveLength(0)
    expect(calls('access_grant')).toHaveLength(0)
  })

  // The person was asked for a file of the very folder that the session edits.
  it('does not prompt for what the session may do already', async () => {
    backend({
      access_prepare: () => ({ status: 'held', modelResult: '{"status":"granted"}' }),
    })
    const out = await runAccessRequest(
      { path: 'D:\\p\\a.js', reason: 'add a test', access_mode: 'write' },
      't1',
      { ...opts, writeGrant: 'grant-1' }
    )
    expect(JSON.parse(out)).toEqual({ status: 'granted' })
    expect(calls('access_prepare')[0][1].writeGrant).toBe('grant-1')
    expect(useAccessRequests.getState().queue).toHaveLength(0)
    expect(calls('access_grant')).toHaveLength(0)
  })

  it('asks for write only when the model asks for write, as its own request', async () => {
    const run = runAccessRequest(
      { path: 'D:\\p', reason: 'fix typo', access_mode: 'write' },
      't1',
      opts
    )
    const head = await answerNext('session')
    expect(head.prepared.mode).toBe('write')
    await run
    expect(calls('access_prepare')[0][1].accessMode).toBe('write')
    expect(calls('access_grant')[0][1].accessMode).toBe('write')
  })

  it('refuses an unknown mode and a missing reason without prompting', async () => {
    const bad = JSON.parse(
      await runAccessRequest(
        { path: 'D:\\p', reason: 'r', access_mode: 'admin' },
        't1',
        opts
      )
    )
    expect(bad.code).toBe('invalid_mode')
    const noReason = JSON.parse(
      await runAccessRequest({ path: 'D:\\p' }, 't1', opts)
    )
    expect(noReason.code).toBe('missing_reason')
    expect(calls('access_prepare')).toHaveLength(0)
  })

  it('answers unavailable at once when no prompt can be shown', async () => {
    detach()
    const out = JSON.parse(
      await runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', opts)
    )
    expect(out.status).toBe('unavailable')
    expect(out.next).toMatch(/Do not retry/)
    expect(calls('access_grant')).toHaveLength(0)
  })

  it('withdraws the prompt when the run stops', async () => {
    const ac = new AbortController()
    const run = runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', {
      ...opts,
      signal: ac.signal,
    })
    await vi.waitFor(() =>
      expect(useAccessRequests.getState().queue).toHaveLength(1)
    )
    ac.abort()
    expect(JSON.parse(await run).status).toBe('cancelled')
    expect(useAccessRequests.getState().queue).toHaveLength(0)
    expect(calls('access_grant')).toHaveLength(0)
  })

  it('queues simultaneous requests and answers each one separately', async () => {
    const a = runAccessRequest({ path: 'D:\\a', reason: 'a' }, 't1', opts)
    const b = runAccessRequest({ path: 'D:\\b', reason: 'b' }, 't2', opts)
    await vi.waitFor(() =>
      expect(useAccessRequests.getState().queue).toHaveLength(2)
    )
    const [first, second] = useAccessRequests.getState().queue
    // Answering the second first must not touch the first.
    useAccessRequests.getState().answer(second.id, 'deny')
    expect(JSON.parse(await b).status).toBe('denied')
    expect(useAccessRequests.getState().queue).toEqual([first])
    useAccessRequests.getState().answer(first.id, 'session')
    expect(JSON.parse(await a).status).toBe('granted')
    expect(calls('access_grant')).toHaveLength(1)
    expect(calls('access_grant')[0][1].sessionId).toBe('t1')
  })

  it('releases waiting requests when the last prompt surface goes away', async () => {
    const run = runAccessRequest({ path: 'D:\\p', reason: 'r' }, 't1', opts)
    await vi.waitFor(() =>
      expect(useAccessRequests.getState().queue).toHaveLength(1)
    )
    detach()
    expect(JSON.parse(await run).status).toBe('cancelled')
  })
})
