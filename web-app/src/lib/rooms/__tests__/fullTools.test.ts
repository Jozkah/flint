import { beforeEach, describe, expect, it, vi } from 'vitest'

const dispatch = vi.hoisted(() => vi.fn())
const createSurfaceDelegation = vi.hoisted(() => vi.fn())
const delegationOn = vi.hoisted(() => ({ value: true }))
const authorize = vi.hoisted(() => vi.fn())

vi.mock('@/lib/coworkDispatch', () => ({ dispatchCoworkTool: dispatch }))
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({ directEditAuthorize: authorize }))
vi.mock('@/lib/agentTools', () => ({
  getAgentToolSchemas: async () =>
    [
      'bash',
      'read',
      'write',
      'git',
      'skill_read',
      'list_plugins',
      'memory_write',
      'skill_write',
      'request_access',
      'send_message',
      'todo',
    ].map((name) => ({ function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
}))
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ app: () => ({ getJanDataFolder: async () => 'C:/data' }) }),
}))
vi.mock('@/hooks/useWebSearchConfig', () => ({
  useWebSearchConfig: { getState: () => ({ webSearchEnabled: false }) },
}))
vi.mock('@/hooks/useToolApprovalRequests', () => ({
  useToolApprovalRequests: { getState: () => ({ requestApproval: vi.fn().mockResolvedValue(true) }) },
}))

vi.mock('@/lib/surfaceDelegation', () => ({ createSurfaceDelegation }))
vi.mock('@/lib/chatDelegation', () => ({ chatDelegationEnabled: () => delegationOn.value }))

import {
  buildFullFolderTools,
  ROOM_CHILD_MAX_STEPS,
  roomTodoList,
  type RoomDelegation,
} from '../fullTools'

const ctx = {
  roomId: 'r1',
  folder: 'C:/proj',
  extraFolders: ['C:/other'],
  access: 'full' as const,
  participantName: 'Ada',
}

beforeEach(() => {
  dispatch.mockReset()
  authorize.mockReset().mockResolvedValue('grant-1')
  createSurfaceDelegation.mockReset()
  delegationOn.value = true
})

describe('buildFullFolderTools', () => {
  it('offers the shell, git, files, skills and plugins, and withholds the rest', async () => {
    const tools = await buildFullFolderTools(ctx)
    expect(Object.keys(tools).sort()).toEqual(['bash', 'git', 'list_plugins', 'read', 'skill_read', 'todo', 'write'])
  })

  it('covers every attached folder with one write grant', async () => {
    await buildFullFolderTools(ctx)
    expect(authorize).toHaveBeenCalledWith('C:/data', 'r1', 'C:/proj', ['C:/other'])
  })

  it.each(['review', 'ask', 'auto', 'bypass'] as const)(
    'runs the dispatcher in the %s mode chosen for the participant, with the same folders and grant',
    async (permissionMode) => {
      dispatch.mockResolvedValue({ output: 'done', isError: false })
      const tools = await buildFullFolderTools({ ...ctx, permissionMode })
      await (tools.bash as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
        { command: 'ls' },
        { toolCallId: 'c1' }
      )
      expect(dispatch.mock.calls[0][1]).toMatchObject({
        mode: permissionMode,
        readOnlyFolder: 'C:/proj',
        extraFolders: ['C:/other'],
        access: 'edit-folder',
        writeGrant: 'grant-1',
      })
    }
  )

  it('asks (ask mode) when no mode was chosen', async () => {
    dispatch.mockResolvedValue({ output: 'done', isError: false })
    const tools = await buildFullFolderTools(ctx)
    await (tools.bash as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
      { command: 'ls' },
      { toolCallId: 'c2' }
    )
    expect(dispatch.mock.calls[0][1].mode).toBe('ask')
  })

  it('sends each call through the Cowork dispatcher in ask mode, as the speaking participant', async () => {
    dispatch.mockResolvedValue({ output: 'done', isError: false })
    const tools = await buildFullFolderTools(ctx)
    const out = await (tools.bash as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
      { command: 'ls' },
      { toolCallId: 'c1' }
    )
    expect(out).toBe('done')
    const [call, dctx] = dispatch.mock.calls[0]
    expect(call).toMatchObject({ toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } })
    expect(dctx).toMatchObject({
      sessionId: 'r1',
      mode: 'ask',
      access: 'edit-folder',
      writeGrant: 'grant-1',
      extraFolders: ['C:/other'],
    })
    expect(dctx.activity.agent).toBe('Ada')
  })

  it('dispatches each participant calls under the session its write grant was issued to', async () => {
    dispatch.mockResolvedValue({ output: 'done', isError: false })
    authorize.mockClear()
    const tools = await buildFullFolderTools({ ...ctx, participantId: 'pa' })
    await (tools.write as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
      { path: 'a.md', content: 'x' },
      {}
    )
    const grantSession = (authorize.mock.calls[0] as unknown[])[1]
    expect(grantSession).toBe('r1--pa')
    // The backend resolves a grant only for the thread that holds it; any other
    // id reads as no grant and every write is refused as read-only.
    const dctx = dispatch.mock.calls.at(-1)![1]
    expect(dctx.sessionId).toBe(grantSession)
    expect(dctx.editConsent.sessionId).toBe(grantSession)
    // ...but its approval prompts belong to the room, or the header chip names
    // "New Thread", opens a chat, and the room never shows the card.
    expect(dctx.approvalThreadId).toBe('r1')
  })

  it('reports how long each call took, for the tool details', async () => {
    dispatch.mockResolvedValue({ output: 'done', isError: false })
    const activity = vi.fn()
    const tools = await buildFullFolderTools(ctx, activity)
    await (tools.bash as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
      { command: 'ls' },
      {}
    )
    expect(activity).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'bash', ms: expect.any(Number) })
    )
  })

  it('reports a refused call as an error the model can read', async () => {
    dispatch.mockResolvedValue({ output: 'The user did not allow `bash`.', isError: true })
    const tools = await buildFullFolderTools(ctx)
    const out = await (tools.bash as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute({}, {})
    expect(out).toBe('ERROR: The user did not allow `bash`.')
  })

  it('falls back to reading and sandboxed commands when no write grant can be made', async () => {
    authorize.mockRejectedValue(new Error('no'))
    dispatch.mockResolvedValue({ output: 'ok' })
    const tools = await buildFullFolderTools(ctx)
    await (tools.read as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute({}, {})
    expect(dispatch.mock.calls[0][1]).toMatchObject({ access: 'review-only' })
  })

  it('has no tools without a folder', async () => {
    expect(await buildFullFolderTools({ ...ctx, folder: null })).toEqual({})
  })
})

describe('delegation in a room', () => {
  const run = vi.fn()
  const delegation: RoomDelegation = {
    model: () => ({}) as never,
    modelId: 'qwen',
    providerId: 'gateway',
    window: 32_768,
    providerOptions: () => undefined,
    turnId: 't1',
    onUsage: vi.fn(),
  }
  beforeEach(() => {
    run.mockReset().mockResolvedValue({ output: 'child answer' })
    createSurfaceDelegation.mockResolvedValue({ tools: { task: { description: 'task tool' } }, tasks: {}, run })
  })

  it('offers the foreground task to a full-access participant, and nothing else of the family', async () => {
    const tools = await buildFullFolderTools({ ...ctx, tokenBudget: 50_000 }, undefined, delegation)
    expect(Object.keys(tools)).toContain('task')
    expect(Object.keys(tools)).not.toContain('await_task')
    const spec = createSurfaceDelegation.mock.calls[0][0]
    expect(spec).toMatchObject({
      id: 'r1',
      background: false,
      scope: 'session',
      maxSteps: ROOM_CHILD_MAX_STEPS,
      folders: ['C:/proj', 'C:/other'],
      asker: 'Ada',
    })
  })

  it('does not offer it without delegation deps, with the setting off, or with no budget left', async () => {
    expect(Object.keys(await buildFullFolderTools(ctx))).not.toContain('task')
    delegationOn.value = false
    expect(Object.keys(await buildFullFolderTools(ctx, undefined, delegation))).not.toContain('task')
    delegationOn.value = true
    expect(Object.keys(await buildFullFolderTools({ ...ctx, tokenBudget: 0 }, undefined, delegation))).not.toContain('task')
    expect(createSurfaceDelegation).not.toHaveBeenCalled()
  })

  it('holds a child to the tokens the room has left', async () => {
    await buildFullFolderTools({ ...ctx, tokenBudget: 80_000 }, undefined, delegation)
    const { tokenLimit } = createSurfaceDelegation.mock.calls[0][0]
    expect(tokenLimit()).toBe(80_000)
    // A room with no limit left to state puts none on the child.
    await buildFullFolderTools(ctx, undefined, delegation)
    expect(createSurfaceDelegation.mock.calls[1][0].tokenLimit).toBeUndefined()
  })

  it('has no git reads to lend when the participant’s git is switched off', async () => {
    await buildFullFolderTools({ ...ctx, tokenBudget: 1000 }, undefined, delegation)
    expect(createSurfaceDelegation.mock.calls[0][0].parentHoldsGit).toBe(true)
    createSurfaceDelegation.mockClear()
    await buildFullFolderTools({ ...ctx, tokenBudget: 1000, disabledTools: ['git'] }, undefined, delegation)
    expect(createSurfaceDelegation.mock.calls[0][0].parentHoldsGit).toBe(false)
  })

  it('runs the call through the shared delegation and reports it as room activity', async () => {
    const activity = vi.fn()
    const tools = await buildFullFolderTools({ ...ctx, tokenBudget: 1000 }, activity, delegation)
    const out = await (tools.task as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute(
      { subagent_name: 'explorer', description: 'look' },
      { toolCallId: 'c9' }
    )
    expect(out).toBe('child answer')
    expect(run.mock.calls[0][0]).toMatchObject({ toolCallId: 'c9', toolName: 'task' })
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ name: 'task', ok: true }))
  })

  it('reports a failed child as an error the model can read', async () => {
    run.mockResolvedValue({ output: 'stopped after 10 steps', isError: true })
    const tools = await buildFullFolderTools({ ...ctx, tokenBudget: 1000 }, undefined, delegation)
    const out = await (tools.task as unknown as { execute: (i: unknown, o: unknown) => Promise<string> }).execute({}, {})
    expect(out).toBe('ERROR: stopped after 10 steps')
  })

  it('offers it to no one without a folder', async () => {
    expect(await buildFullFolderTools({ ...ctx, folder: null }, undefined, delegation)).toEqual({})
  })
})

describe('todo list in a room', () => {
  type Ctx = { onTodo: (i: unknown) => Promise<{ output: string; isError?: boolean }> }
  const onTodoOf = async (who: string, roomId = 'r1') => {
    dispatch.mockReset().mockResolvedValue({ output: 'x', isError: false })
    const tools = await buildFullFolderTools({ ...ctx, roomId, participantName: who })
    await (tools.bash as unknown as { execute: (i: unknown) => Promise<string> }).execute({})
    return (dispatch.mock.calls[0][1] as Ctx).onTodo
  }

  it('keeps a plan per participant instead of refusing the tool', async () => {
    const onTodo = await onTodoOf('Ada', 'todo-room')
    const out = await onTodo({ op: 'init', list: [{ phase: 'Fix', items: ['read', 'patch'] }] })
    expect(out.isError).toBeFalsy()
    expect(out.output).toContain('patch')
    expect(roomTodoList('todo-room', 'Ada')?.phases[0].tasks).toHaveLength(2)
    // Another participant starts with its own empty list.
    expect(roomTodoList('todo-room', 'Bo')).toBeUndefined()
    // The next turn of the same participant sees the same plan.
    const again = await onTodoOf('Ada', 'todo-room')
    const view = await again({ op: 'done', task: 'read' })
    expect(view.isError).toBeFalsy()
    expect(roomTodoList('todo-room', 'Ada')?.phases[0].tasks[0].status).toBe('completed')
  })

  it('keeps separate plans for two participants with the same name', async () => {
    const plan = async (participantId: string) => {
      dispatch.mockReset().mockResolvedValue({ output: 'x', isError: false })
      const tools = await buildFullFolderTools({ ...ctx, roomId: 'twins', participantName: 'Ada', participantId })
      await (tools.bash as unknown as { execute: (i: unknown) => Promise<string> }).execute({})
      return (dispatch.mock.calls[0][1] as Ctx).onTodo
    }
    await (await plan('p-1'))({ op: 'init', list: [{ phase: 'One', items: ['a'] }] })
    expect(roomTodoList('twins', 'p-1')?.phases[0].tasks).toHaveLength(1)
    expect(roomTodoList('twins', 'p-2')).toBeUndefined()
    await (await plan('p-2'))({ op: 'init', list: [{ phase: 'Two', items: ['b', 'c'] }] })
    expect(roomTodoList('twins', 'p-1')?.phases[0].tasks).toHaveLength(1)
    expect(roomTodoList('twins', 'p-2')?.phases[0].tasks).toHaveLength(2)
  })

  it('reports a bad call as an error the model can read', async () => {
    const onTodo = await onTodoOf('Ada', 'todo-room-2')
    const out = await onTodo({})
    expect(out.isError).toBe(true)
    expect(out.output).toMatch(/^ERROR:/)
  })
})
