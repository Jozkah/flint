import { beforeEach, describe, expect, it, vi } from 'vitest'

const advertisedToolSchemas = vi.fn()
const executeTool = vi.fn()
const executeToolStreaming = vi.fn()
const threadWorkspaceDelete = vi.fn()
const threadWorkspaceSweep = vi.fn()
const sandboxStatus = vi.fn()
const sandboxToolchains = vi.fn()
const getJanDataFolder = vi.fn()

vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  advertisedToolSchemas: (...args: unknown[]) => advertisedToolSchemas(...args),
  executeTool: (...args: unknown[]) => executeTool(...args),
  executeToolStreaming: (...args: unknown[]) => executeToolStreaming(...args),
  threadWorkspaceDelete: (...args: unknown[]) => threadWorkspaceDelete(...args),
  threadWorkspaceSweep: (...args: unknown[]) => threadWorkspaceSweep(...args),
  sandboxStatus: () => sandboxStatus(),
  sandboxToolchains: () => sandboxToolchains(),
}))

const invoke = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: class {
    onmessage: (m: unknown) => void = () => {}
  },
}))

vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ app: () => ({ getJanDataFolder }) }),
}))

const schemaFor = (name: string) => ({
  type: 'function' as const,
  function: { name, description: `${name} desc`, parameters: {} },
})

/**
 * What the backend answers. The environment decides which tools exist, so a
 * test that wants `bash` withheld says so the way production does -- by having
 * the backend omit it with a reason -- rather than by faking a sandbox probe.
 */
const advertising = (
  schemas: string[],
  omitted: { name: string; component?: string; reason?: string }[] = []
) => ({
  schemas: schemas.map(schemaFor),
  omitted: omitted.map((o) => ({
    name: o.name,
    component: o.component ?? 'sandbox',
    reason: o.reason ?? 'sandbox-unavailable',
    message: o.name + ' needs something this machine does not have.',
  })),
})

describe('agentTools', () => {
  beforeEach(() => {
    vi.resetModules()
    advertisedToolSchemas.mockReset()
    executeTool.mockReset()
    threadWorkspaceDelete.mockReset().mockResolvedValue(undefined)
    threadWorkspaceSweep.mockReset().mockResolvedValue(0)
    sandboxStatus
      .mockReset()
      .mockResolvedValue({ backend: 'bubblewrap', enforces: true })
    getJanDataFolder.mockReset().mockResolvedValue('/data')
  })

  it('shows every character of host commands and clipboard writes before approval', async () => {
    const { describeHostAction } = await import('../agentTools')
    const tail = 'DANGEROUS_TAIL'
    const long = 'x'.repeat(1600) + tail
    expect(await describeHostAction({ script: long }, 'thread', 'host_powershell')).toContain(long)
    expect(await describeHostAction({ command: long, host: 'example.org' }, 'thread', 'host_ssh')).toContain(long)
    expect(await describeHostAction({ command: long }, 'thread', 'host_wsl')).toContain(long)
    expect(await describeHostAction({ action: 'write', text: long }, 'thread', 'clipboard')).toContain(long)
  })

  it('registers a chat host call under its own tool-call id, so its card can show Allow', async () => {
    const { approveHostAction } = await import('../agentTools')
    const { hostCallOptions } = await import('../hostAsked')
    const { useToolApprovalRequests } = await import('@/hooks/useToolApprovalRequests')
    const asked = approveHostAction(
      { script: 'Get-Date' },
      'thread-1',
      { ...hostCallOptions('host_powershell', 'call-42') },
      'host_powershell'
    )
    await vi.waitFor(() =>
      expect(useToolApprovalRequests.getState().pending['call-42']).toBeDefined()
    )
    useToolApprovalRequests.getState().pending['call-42'].resolve(true)
    expect(await asked).toBeNull()
  })

  it('asks a room participant host call under the room, not under its grant session', async () => {
    const { approveHostAction } = await import('../agentTools')
    const { useToolApprovalRequests } = await import('@/hooks/useToolApprovalRequests')
    const asked = approveHostAction(
      { script: 'Get-Date' },
      'room-1--p1',
      { callId: 'call-room', approvalThreadId: 'room-1' },
      'host_powershell'
    )
    await vi.waitFor(() =>
      expect(useToolApprovalRequests.getState().pending['call-room']).toBeDefined()
    )
    expect(useToolApprovalRequests.getState().pending['call-room'].threadId).toBe('room-1')
    useToolApprovalRequests.getState().pending['call-room'].resolve(true)
    expect(await asked).toBeNull()
  })

  // Discord report: a shell call the backend asks about every time came back
  // as "needs user approval (Ask) and is not available yet" with no card, so
  // the model had to ask in prose. The refusal is now the question.
  describe('a backend Ask', () => {
    // An error, as every refusal of the backend is, not a result.
    const ASK = { message: "tool 'bash' needs user approval (Ask) and is not available yet" }

    it('puts the call to the user and sends it again with their answer', async () => {
      executeTool
        .mockRejectedValueOnce(ASK)
        .mockResolvedValueOnce({ content: 'ran', diff: null, isError: false })
      const { executeAgentTool } = await import('../agentTools')
      const { useToolApprovalRequests } = await import('@/hooks/useToolApprovalRequests')
      const run = executeAgentTool('bash', { command: 'rm -rf ~' }, 'thread-1', {
        callId: 'call-ask',
      })
      await vi.waitFor(() =>
        expect(useToolApprovalRequests.getState().pending['call-ask']).toBeDefined()
      )
      expect(useToolApprovalRequests.getState().pending['call-ask'].toolName).toBe('bash')
      useToolApprovalRequests.getState().pending['call-ask'].resolve(true)
      expect(await run).toMatchObject({ content: 'ran' })
      expect(executeTool).toHaveBeenCalledTimes(2)
      // The last argument is the approval the backend is told.
      expect(executeTool.mock.calls[1].at(-1)).toBe('prompted')
      expect(executeTool.mock.calls[0].at(-1)).not.toBe('prompted')
    })

    // The card spoke of deleting a home folder when a registry key was to be read.
    it('says what the question is about', async () => {
      const { executeAgentTool } = await import('../agentTools')
      const { useToolApprovalRequests } = await import('@/hooks/useToolApprovalRequests')
      const about = async (tool: string, input: unknown) => {
        executeTool.mockRejectedValueOnce(ASK)
        const run = executeAgentTool(tool, input, 'thread-1', { callId: `about-${tool}` })
        await vi.waitFor(() =>
          expect(useToolApprovalRequests.getState().pending[`about-${tool}`]).toBeDefined()
        )
        const asked = useToolApprovalRequests.getState().pending[`about-${tool}`]
        asked.resolve(false)
        await run
        return asked.taskContext
      }
      expect(await about('host_query', { query: 'registry' })).toMatch(/only reads/)
      expect(await about('local_http', { url: 'http://localhost:3000' })).toMatch(/server on this computer/)
      expect(await about('bash', { command: 'rm -rf ~' })).toMatch(/home or root folder/)
    })

    it('does not run it again when the user declines', async () => {
      executeTool.mockRejectedValueOnce(ASK)
      const { executeAgentTool } = await import('../agentTools')
      const { useToolApprovalRequests } = await import('@/hooks/useToolApprovalRequests')
      const run = executeAgentTool('bash', { command: 'rm -rf ~' }, 'thread-1', {
        callId: 'call-no',
      })
      await vi.waitFor(() =>
        expect(useToolApprovalRequests.getState().pending['call-no']).toBeDefined()
      )
      useToolApprovalRequests.getState().pending['call-no'].resolve(false)
      expect((await run).error).toMatch(/declined/)
      expect(executeTool).toHaveBeenCalledTimes(1)
    })

    it('says nobody can approve it in an unattended run', async () => {
      executeTool.mockRejectedValueOnce(ASK)
      const { executeAgentTool } = await import('../agentTools')
      const r = await executeAgentTool('bash', { command: 'rm -rf ~' }, 'thread-1', {
        unattended: true,
      })
      expect(r.error).toMatch(/nobody is available to ask/)
      expect(executeTool).toHaveBeenCalledTimes(1)
    })

    it('asks only once: a call already answered on a card is not asked again', async () => {
      executeTool.mockRejectedValueOnce(ASK)
      const { executeAgentTool } = await import('../agentTools')
      const r = await executeAgentTool('bash', { command: 'x' }, 'thread-1', {
        approvalSource: 'prompted',
      })
      expect(r.error).toMatch(/not available yet/)
      expect(executeTool).toHaveBeenCalledTimes(1)
    })
  })

  it('withholds bash and refuses a bash call while the shell switch is off', async () => {
    advertisedToolSchemas.mockResolvedValue(advertising(['read', 'bash']))
    const { getAgentToolSchemas, executeAgentTool } = await import('../agentTools')
    const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')

    const names = async () =>
      (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(await names()).toEqual(['read', 'bash'])

    useAgentToolsConfig.setState({ shellEnabled: false })
    expect(await names()).toEqual(['read'])
    const refused = await executeAgentTool('bash', { command: 'ls' }, 'thread-1')
    expect(refused.error).toMatch(/shell is turned off/i)
    expect(executeTool).not.toHaveBeenCalled()
    useAgentToolsConfig.setState({ shellEnabled: true })
  })

  it('refuses a shell call in chat while the composer shell switch is off', async () => {
    const { chatAgentToolRefusal } = await import('../agentTools')
    const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
    const { useChatShell } = await import('@/hooks/useChatShell')

    const before = useAgentToolsConfig.getState().agentToolsEnabled
    useAgentToolsConfig.setState({ agentToolsEnabled: true })
    useChatShell.setState({ shellEnabled: false })
    expect(chatAgentToolRefusal('bash')).toMatch(/turned off/i)
    expect(chatAgentToolRefusal('read')).toBeNull()
    useChatShell.setState({ shellEnabled: true })
    expect(chatAgentToolRefusal('bash')).toBeNull()
    useAgentToolsConfig.setState({ agentToolsEnabled: before })
  })

  it('refuses host and shell tools in chat while Agent Tools is off', async () => {
    const { chatAgentToolRefusal } = await import('../agentTools')
    const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')

    useAgentToolsConfig.setState({ agentToolsEnabled: false })
    expect(chatAgentToolRefusal('host_powershell')).toMatch(/turned off/i)
    expect(chatAgentToolRefusal('bash')).toMatch(/turned off/i)
    expect(chatAgentToolRefusal('list_plugins')).toBeNull()
    expect(chatAgentToolRefusal('some_mcp_tool')).toBeNull()

    useAgentToolsConfig.setState({ agentToolsEnabled: true })
    expect(chatAgentToolRefusal('host_powershell')).toBeNull()
    useAgentToolsConfig.setState({ agentToolsEnabled: false })
  })

  /// The list depends on the folder it was computed for. One module-level
  /// cache shared by chat and Cowork let whichever surface asked first decide
  /// the tool set for every later caller -- a folderless chat's answer served
  /// to a Cowork session with a folder, for the life of the page.
  it('does not serve the tool list of one folder to another', async () => {
    advertisedToolSchemas.mockImplementation(async (projectRoot?: string) =>
      projectRoot
        ? advertising(['read', 'ls', 'write'])
        : advertising(
            [],
            [
              {
                name: 'ls',
                component: 'filesystem',
                reason: 'workspace-unattached',
              },
            ]
          )
    )
    const { getAgentToolSchemas } = await import('../agentTools')

    const without = await getAgentToolSchemas()
    expect(without.map((s) => s.function.name)).not.toContain('ls')

    const withFolder = await getAgentToolSchemas('/proj')
    expect(withFolder.map((s) => s.function.name)).toContain('ls')
    expect(advertisedToolSchemas).toHaveBeenCalledTimes(2)

    // And the same question twice is still answered from the cache.
    await getAgentToolSchemas('/proj')
    expect(advertisedToolSchemas).toHaveBeenCalledTimes(2)
  })

  /// The messaging tools are offered only to the session scope, which the
  /// generated binding cannot pass, so a scoped request calls the plugin
  /// command itself -- and is cached apart from the thread list.
  it('passes the session scope to the backend and caches it apart from threads', async () => {
    const messaging = [
      'list_sessions',
      'send_message',
      'read_messages',
      'wait_for_reply',
    ]
    advertisedToolSchemas.mockResolvedValue(advertising(['read']))
    invoke.mockReset().mockResolvedValue(advertising(['read', ...messaging]))
    const { getAgentToolSchemas } = await import('../agentTools')

    const thread = (await getAgentToolSchemas('/p')).map((s) => s.function.name)
    expect(thread).toEqual(['read'])
    expect(invoke).not.toHaveBeenCalled()

    const session = (
      await getAgentToolSchemas('/p', undefined, 'session' as never)
    ).map((s) => s.function.name)
    expect(session).toEqual(['read', ...messaging])
    expect(invoke).toHaveBeenCalledWith(
      'plugin:agent-tools|advertised_tool_schemas',
      {
        projectRoot: '/p',
        reported: undefined,
        scope: 'session',
      }
    )
  })

  it('keeps the tools meant for children out of what an agent is offered', async () => {
    advertisedToolSchemas.mockResolvedValue({
      ...advertising(['read', 'git']),
      childSchemas: [schemaFor('git_read')],
    })
    const { getAgentToolSchemas, AGENT_TOOL_NAMES } = await import('../agentTools')
    const { withGitRead } = await import('../gitRead')
    const offered = (await getAgentToolSchemas('/p')).map((s) => s.function.name)
    expect(offered).toEqual(expect.arrayContaining(['read', 'git']))
    expect(offered).not.toContain('git_read')
    expect(Object.keys(withGitRead({ git: {} as never }))).toEqual(['git', 'git_read'])
    // Known by name, so a child's call is run and shown as Flint's own tool.
    expect(AGENT_TOOL_NAMES.has('git_read')).toBe(true)
  })

  it('advertises the workspace tools including writes and bash', async () => {
    const { AGENT_TOOL_NAMES } = await import('../agentTools')
    for (const name of ['read', 'ls', 'find', 'grep', 'bash']) {
      expect(AGENT_TOOL_NAMES.has(name)).toBe(true)
    }
    // write/edit can only touch the thread's ephemeral sandbox, so they are
    // allowed there without a prompt -- withholding them while bash can write
    // the same files would be a restriction a sibling tool bypasses.
    for (const name of ['write', 'edit']) {
      expect(AGENT_TOOL_NAMES.has(name)).toBe(true)
    }
    // Already advertised through the websearch plugin.
    for (const name of ['web_search', 'web_fetch']) {
      expect(AGENT_TOOL_NAMES.has(name)).toBe(false)
    }
  })

  it('filters the backend list down to the tools this surface dispatches', async () => {
    advertisedToolSchemas.mockResolvedValue(
      advertising(['read', 'write', 'memory_write', 'web_search'])
    )
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    // `web_search` is advertised through the websearch plugin instead, so it
    // is dropped here even though the environment allows it.
    expect(names).toEqual(['read', 'write', 'memory_write'])
  })

  it('probes readiness for the project the tools will work in', async () => {
    advertisedToolSchemas.mockResolvedValue(advertising(['read']))
    const { getAgentToolSchemas } = await import('../agentTools')
    const reported = [
      {
        component: 'model',
        state: 'ready',
        reason: 'ok',
        message: 'fine',
        checkedAtMs: 1,
        retryable: false,
        capabilities: ['model.dispatch'],
        details: [],
      },
    ]
    await getAgentToolSchemas('/proj', reported as never)
    expect(advertisedToolSchemas).toHaveBeenCalledWith('/proj', reported)
  })

  /// The diff must reach the caller so the UI can render it, but stay out of
  /// `content`, which is what gets sent back to the model.
  it('returns the diff alongside content, not inside it', async () => {
    executeTool.mockResolvedValue({
      content: 'Applied 1 edit(s) to a.txt',
      diff: '@@ edit 1/1 @@\n-    1 | a\n+    1 | A',
      isError: false,
    })
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('edit', { path: 'a.txt' }, 'thread-1')
    expect(result.content).toBe('Applied 1 edit(s) to a.txt')
    expect(result.diff).toContain('+    1 | A')
    expect(String(result.content)).not.toContain('@@')
  })

  it('omits the diff for tools that produce none', async () => {
    executeTool.mockResolvedValue({
      content: 'a.txt',
      diff: null,
      isError: false,
    })
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('ls', {}, 'thread-1')
    expect(result.diff).toBeUndefined()
  })

  it('offers bash when the environment can run it', async () => {
    advertisedToolSchemas.mockResolvedValue(advertising(['read', 'bash']))
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['read', 'bash'])
  })

  // Offering a tool the executor will always refuse wastes a model turn, so an
  // unconfinable host must not see bash at all.
  it('withholds bash when the environment cannot run it', async () => {
    advertisedToolSchemas.mockResolvedValue(
      advertising(['read'], [{ name: 'bash' }])
    )
    const { getAgentToolSchemas } = await import('../agentTools')
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['read'])
  })

  // A shell that cannot start must cost the session its shell tool and nothing
  // else. This is the whole point of per-component readiness.
  it('keeps the file tools when the shell is the thing that failed', async () => {
    advertisedToolSchemas.mockResolvedValue(
      advertising(
        ['read', 'ls', 'grep', 'write', 'edit'],
        [
          {
            name: 'bash',
            component: 'shell',
            reason: 'shell-runtime-incompatible',
          },
        ]
      )
    )
    const { getAgentToolSchemas, omittedAgentTools } = await import(
      '../agentTools'
    )
    const names = (await getAgentToolSchemas()).map((s) => s.function.name)
    expect(names).toEqual(['read', 'ls', 'grep', 'write', 'edit'])
    // The reason is kept, so a tool that vanished stays distinguishable from a
    // bug.
    expect(omittedAgentTools()).toEqual([
      expect.objectContaining({
        name: 'bash',
        component: 'shell',
        reason: 'shell-runtime-incompatible',
      }),
    ])
  })

  it('keeps the previous list when the readiness call itself fails', async () => {
    advertisedToolSchemas.mockRejectedValue(new Error('probe exploded'))
    const { getAgentToolSchemas } = await import('../agentTools')
    // An empty tool set would silently turn an agent into a chatbot, so a
    // transport failure withholds nothing beyond what is already withheld.
    expect(await getAgentToolSchemas()).toEqual([])
    expect(advertisedToolSchemas).toHaveBeenCalled()
  })

  // Installing a backend, fixing a permission or attaching a folder has to
  // reach the next dispatch without restarting the session.
  it('rebuilds the list after a readiness refresh', async () => {
    advertisedToolSchemas.mockResolvedValue(
      advertising(['read'], [{ name: 'bash' }])
    )
    const { getAgentToolSchemas, refreshSandboxStatus } = await import(
      '../agentTools'
    )
    expect((await getAgentToolSchemas()).map((s) => s.function.name)).toEqual([
      'read',
    ])

    advertisedToolSchemas.mockResolvedValue(advertising(['read', 'bash']))
    // Without the refresh the cache would keep serving the old answer.
    expect((await getAgentToolSchemas()).map((s) => s.function.name)).toEqual([
      'read',
    ])
    await refreshSandboxStatus()
    expect((await getAgentToolSchemas()).map((s) => s.function.name)).toEqual([
      'read',
      'bash',
    ])
  })

  it('still reports the sandbox backend for the system prompt', async () => {
    sandboxStatus.mockRejectedValue(new Error('probe exploded'))
    advertisedToolSchemas.mockResolvedValue(advertising(['read']))
    const { getAgentToolSchemas, sandboxEnforces } = await import(
      '../agentTools'
    )
    await getAgentToolSchemas()
    expect(sandboxEnforces()).toBe(false)
  })

  it('retries tool discovery after a transient sandbox status failure', async () => {
    sandboxStatus
      .mockRejectedValueOnce(new Error('startup race'))
      .mockResolvedValue({ backend: 'appcontainer', enforces: true })
    advertisedToolSchemas
      .mockResolvedValueOnce(advertising(['read']))
      .mockResolvedValue(advertising(['read', 'bash']))
    const { getAgentToolSchemas, sandboxEnforces } = await import('../agentTools')

    expect((await getAgentToolSchemas()).map((s) => s.function.name)).toEqual(['read'])
    expect(sandboxEnforces()).toBe(false)
    expect((await getAgentToolSchemas()).map((s) => s.function.name)).toEqual([
      'read',
      'bash',
    ])
    expect(sandboxEnforces()).toBe(true)
    expect(sandboxStatus).toHaveBeenCalledTimes(2)
  })

  /// AH-202: the run id is what the backend journals a turn's file changes
  /// under. Dropped here, nothing could ever be undone.
  it('forwards the run a call belongs to, for undo', async () => {
    executeTool.mockResolvedValue({ content: '', diff: null, isError: false })
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('write', { path: 'a.txt' }, 'session-1', {
      scope: 'session',
      undoRun: 'run-7',
    })
    const call = executeTool.mock.calls.at(-1) as unknown[]
    expect(call[9]).toBe('session')
    expect(call[11]).toBe('run-7')
  })

  it('streams bash output in seq order when a sink is given', async () => {
    executeToolStreaming.mockImplementation(
      async (
        _d: string,
        _t: string,
        _n: string,
        _a: unknown,
        channel: { onmessage: (m: { seq: number; text: string }) => void }
      ) => {
        channel.onmessage({ seq: 1, text: 'b' })
        channel.onmessage({ seq: 0, text: 'a' })
        channel.onmessage({ seq: 2, text: 'c' })
        return { content: 'abc [exit 0]', diff: null, isError: false }
      }
    )
    const chunks: string[] = []
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('bash', { command: 'x' }, 't', {
      onOutput: (text) => chunks.push(text),
    })
    expect(chunks).toEqual(['a', 'b', 'c'])
    expect(result.content).toBe('abc [exit 0]')
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('does not hold output forever behind a chunk that never arrives', async () => {
    executeToolStreaming.mockImplementation(
      async (
        _d: string,
        _t: string,
        _n: string,
        _a: unknown,
        channel: { onmessage: (m: { seq: number; text: string }) => void }
      ) => {
        // seq 0 is lost; everything after it still has to reach the sink.
        for (let seq = 1; seq <= 400; seq++) channel.onmessage({ seq, text: `${seq};` })
        return { content: 'done [exit 0]', diff: null, isError: false }
      }
    )
    const chunks: string[] = []
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('bash', { command: 'x' }, 't', {
      onOutput: (text) => chunks.push(text),
    })
    expect(chunks).toHaveLength(400)
    expect(chunks[0]).toBe('1;')
    expect(chunks[399]).toBe('400;')
  })

  // Cancellation goes by call id (`cancel_tool`), so the streaming path has
  // to carry it exactly as the plain one does; a failed command comes back as
  // the same error result, with only the chunks that arrived streamed.
  it('streams with the call id, so a stop still reaches the command', async () => {
    executeToolStreaming.mockImplementation(
      async (
        _d: string,
        _t: string,
        _n: string,
        _a: unknown,
        channel: { onmessage: (m: { seq: number; text: string }) => void }
      ) => {
        channel.onmessage({ seq: 0, text: '\x1b[31mboom\x1b[0m\n' })
        return { content: 'boom\n[exit 2]', diff: null, isError: true }
      }
    )
    const chunks: string[] = []
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('bash', { command: 'x' }, 't', {
      callId: 'call-9',
      onOutput: (text) => chunks.push(text),
    })
    const options = executeToolStreaming.mock.calls.at(-1)?.[5] as {
      callId?: string
    }
    expect(options.callId).toBe('call-9')
    expect(chunks).toEqual(['\x1b[31mboom\x1b[0m\n'])
    expect(result.error).toBe('boom\n[exit 2]')
  })

  it('passes the network setting through to the plugin', async () => {
    executeTool.mockResolvedValue({ content: '', diff: null, isError: false })
    const { useAgentToolsConfig } = await import('@/hooks/useAgentToolsConfig')
    const { executeAgentTool } = await import('../agentTools')

    await executeAgentTool('bash', { command: 'ls' }, 'thread-1')
    expect(executeTool).toHaveBeenLastCalledWith(
      '/data',
      'thread-1',
      'bash',
      { command: 'ls' },
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      'thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    )

    useAgentToolsConfig.getState().setBashNetworkEnabled(true)
    await executeAgentTool('bash', { command: 'ls' }, 'thread-1')
    expect(executeTool).toHaveBeenLastCalledWith(
      '/data',
      'thread-1',
      'bash',
      { command: 'ls' },
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      'thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    )
    useAgentToolsConfig.getState().setBashNetworkEnabled(false)
  })

  it('caches the schemas so every turn does not re-cross IPC', async () => {
    // The backend probe starts a sandboxed shell, so re-asking per turn would
    // put a process launch in front of every model reply.
    advertisedToolSchemas.mockResolvedValue(advertising(['read']))
    const { getAgentToolSchemas } = await import('../agentTools')
    await getAgentToolSchemas()
    await getAgentToolSchemas()
    expect(advertisedToolSchemas).toHaveBeenCalledTimes(1)
  })

  /// The thread id scopes the sandbox, so it must reach the plugin on every
  /// call; without it two conversations would share one scratch directory.
  it('scopes execution to the calling thread and attaches no folder by default', async () => {
    executeTool.mockResolvedValue({
      content: 'hello',
      diff: null,
      isError: false,
    })
    const { executeAgentTool } = await import('../agentTools')
    await expect(
      executeAgentTool('read', { path: 'a.txt' }, 'thread-1')
    ).resolves.toEqual({ content: 'hello' })
    expect(executeTool).toHaveBeenCalledWith(
      '/data',
      'thread-1',
      'read',
      { path: 'a.txt' },
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      'thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    )
  })

  // The workspace UI promises "reads from <folder>", so the folder has to reach
  // the plugin; Rust is what makes it read-only.
  it('forwards an attached folder as the read-only project', async () => {
    vi.mocked(executeTool).mockResolvedValue({
      content: 'ok',
      isError: false,
      diff: null,
    } as never)
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('read', { path: 'a.txt' }, 'thread-1', {
      readOnlyProject: '/home/u/repo',
    })
    expect(executeTool).toHaveBeenLastCalledWith(
      '/data',
      'thread-1',
      'read',
      { path: 'a.txt' },
      undefined,
      undefined,
      true,
      '/home/u/repo',
      undefined,
      'thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    )
  })

  it('sends undefined, not null, when no folder is attached', async () => {
    vi.mocked(executeTool).mockResolvedValue({
      content: 'ok',
      isError: false,
      diff: null,
    } as never)
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('read', { path: 'a.txt' }, 'thread-1', null)
    expect(vi.mocked(executeTool).mock.calls.at(-1)?.[7]).toBeUndefined()
  })

  it('maps a gate refusal to an error rather than content', async () => {
    executeTool.mockResolvedValue({
      content: "tool 'write' needs user approval",
      diff: null,
      isError: true,
    })
    const { executeAgentTool } = await import('../agentTools')
    await expect(executeAgentTool('write', {}, 'thread-1')).resolves.toEqual({
      error: "tool 'write' needs user approval",
    })
  })

  it('reports a rejected invoke as an error instead of throwing', async () => {
    executeTool.mockRejectedValue({ message: 'denied by policy' })
    const { executeAgentTool } = await import('../agentTools')
    await expect(executeAgentTool('read', {}, 'thread-1')).resolves.toEqual({
      error: 'denied by policy',
    })
  })

  it('errors when the data folder is unavailable', async () => {
    getJanDataFolder.mockResolvedValue(undefined)
    const { executeAgentTool } = await import('../agentTools')
    const result = await executeAgentTool('read', {}, 'thread-1')
    expect(result.error).toBeTruthy()
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('coerces a non-object input to empty args', async () => {
    executeTool.mockResolvedValue({ content: '', diff: null, isError: false })
    const { executeAgentTool } = await import('../agentTools')
    await executeAgentTool('memory_list', undefined, 'thread-1')
    expect(executeTool).toHaveBeenCalledWith(
      '/data',
      'thread-1',
      'memory_list',
      {},
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      'thread',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    )
  })

  it('deletes one thread sandbox on cleanup', async () => {
    const { cleanupThreadWorkspace } = await import('../agentTools')
    await cleanupThreadWorkspace('thread-1')
    expect(threadWorkspaceDelete).toHaveBeenCalledWith('/data', 'thread-1')
  })

  /// Deleting a thread must not fail loudly over a leftover directory; the next
  /// startup sweep collects it.
  it('swallows a cleanup failure', async () => {
    threadWorkspaceDelete.mockRejectedValue({ message: 'busy' })
    const { cleanupThreadWorkspace } = await import('../agentTools')
    await expect(cleanupThreadWorkspace('thread-1')).resolves.toBeUndefined()
  })

  it('sweeps with the surviving thread ids', async () => {
    threadWorkspaceSweep.mockResolvedValue(3)
    const { sweepThreadWorkspaces } = await import('../agentTools')
    await expect(sweepThreadWorkspaces(['a', 'b'])).resolves.toBe(3)
    expect(threadWorkspaceSweep).toHaveBeenCalledWith('/data', ['a', 'b'])
  })

  it('reports zero swept when the sweep fails', async () => {
    threadWorkspaceSweep.mockRejectedValue(new Error('nope'))
    const { sweepThreadWorkspaces } = await import('../agentTools')
    await expect(sweepThreadWorkspaces(['a'])).resolves.toBe(0)
  })
})

/**
 * The backend command takes its arguments positionally through the guest
 * binding, and several of them are optional strings. `WorkspaceScope` is a
 * string union, so a scope handed to the wrong slot type-checks and is
 * silently accepted — which is exactly how the Cowork session scope once ended
 * up in the write-grant position, leaving sessions running under the thread
 * sweep that deletes their work.
 *
 * These assert the slots by name rather than trusting the order to stay right.
 */
describe('what reaches the backend command', () => {
  const PARAMS = [
    'dataFolder',
    'threadId',
    'name',
    'args',
    'project',
    'enabledSkills',
    'allowNetwork',
    'readOnlyProject',
    'writeGrant',
    'scope',
  ] as const

  const callArgs = () => {
    const args = executeTool.mock.calls.at(-1) ?? []
    return Object.fromEntries(
      PARAMS.map((name, i) => [name, args[i]])
    ) as Record<(typeof PARAMS)[number], unknown>
  }

  beforeEach(() => {
    vi.resetModules()
    executeTool.mockReset().mockResolvedValue({
      content: 'ok',
      diff: null,
      isError: false,
    })
    getJanDataFolder.mockReset().mockResolvedValue('/jan/data')
  })

  it('puts the session scope in the scope slot, not the grant slot', async () => {
    const { executeAgentTool } = await import('@/lib/agentTools')

    await executeAgentTool('read', { path: 'a' }, 's1', {
      readOnlyProject: '/repo',
      scope: 'session',
    })

    const args = callArgs()
    expect(args.scope).toBe('session')
    expect(args.writeGrant).toBeUndefined()
  })

  it('forwards a write grant in its own slot, leaving the scope intact', async () => {
    const { executeAgentTool } = await import('@/lib/agentTools')

    await executeAgentTool('write', { path: 'a', content: 'x' }, 's1', {
      readOnlyProject: '/repo',
      scope: 'session',
      writeGrant: 'grant-1',
    })

    const args = callArgs()
    expect(args.writeGrant).toBe('grant-1')
    expect(args.scope).toBe('session')
    expect(args.readOnlyProject).toBe('/repo')
    expect(args.threadId).toBe('s1')
  })

  // A run that was never authorized must send nothing at all, rather than an
  // empty string the backend would have to interpret.
  it('sends no grant when the run holds none', async () => {
    const { executeAgentTool } = await import('@/lib/agentTools')

    await executeAgentTool('write', { path: 'a' }, 's1', {
      readOnlyProject: '/repo',
      scope: 'session',
      writeGrant: null,
    })

    expect(callArgs().writeGrant).toBeUndefined()
  })
})

describe('agentTools host-answered tools', () => {
  beforeEach(() => {
    vi.resetModules()
    executeTool.mockReset()
    invoke.mockReset()
    getJanDataFolder.mockReset().mockResolvedValue('/data')
  })

  it('offers request_access and list_plugins', async () => {
    const { AGENT_TOOL_NAMES } = await import('../agentTools')
    expect(AGENT_TOOL_NAMES.has('request_access')).toBe(true)
    expect(AGENT_TOOL_NAMES.has('list_plugins')).toBe(true)
  })

  it('answers list_plugins from Flint plugin state, not the tool core', async () => {
    invoke.mockImplementation((cmd: string) =>
      Promise.resolve(cmd === 'agent_plugin_list' ? [] : undefined)
    )
    const { executeAgentTool } = await import('../agentTools')
    const out = await executeAgentTool('list_plugins', {}, 't1')
    expect(executeTool).not.toHaveBeenCalled()
    expect(JSON.parse(out.content as string).count).toBe(0)
    expect(invoke.mock.calls.map(([c]) => c)).toContain('agent_plugin_list')
  })

  it('routes request_access to the prompt, never straight to the tool core', async () => {
    invoke.mockResolvedValue({
      status: 'refused',
      code: 'drive_root',
      message: 'root',
      modelResult: '{"status":"refused","code":"drive_root"}',
    })
    const { executeAgentTool } = await import('../agentTools')
    const out = await executeAgentTool(
      'request_access',
      { path: 'C:/', reason: 'look' },
      't1',
      { writeGrant: 'grant-1' }
    )
    expect(executeTool).not.toHaveBeenCalled()
    expect(out.error).toBeUndefined()
    expect(JSON.parse(out.content as string).code).toBe('drive_root')
    expect(invoke.mock.calls[0]).toEqual([
      'plugin:agent-tools|access_prepare',
      expect.objectContaining({ writeGrant: 'grant-1' }),
    ])
  })
})

describe('getSandboxToolchains', () => {
  it('passes the probe through and turns unknown or a failure into null', async () => {
    const { getSandboxToolchains } = await import('../agentTools')
    sandboxToolchains.mockResolvedValueOnce({ runnable: ['node'], unavailable: ['python'] })
    expect(await getSandboxToolchains()).toEqual({ runnable: ['node'], unavailable: ['python'] })
    sandboxToolchains.mockResolvedValueOnce(null)
    expect(await getSandboxToolchains()).toBeNull()
    sandboxToolchains.mockRejectedValueOnce(new Error('boom'))
    expect(await getSandboxToolchains()).toBeNull()
  })
})
