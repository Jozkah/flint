import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { runSubagent, compaction, runningWindow, otherModel } = vi.hoisted(() => ({
  runSubagent: vi.fn(),
  compaction: vi.fn(() => undefined),
  runningWindow: vi.fn(async (): Promise<number | null> => null),
  /** Set to give the child a model of its own. */
  otherModel: { current: null as null | { provider: string; id: string } },
}))
vi.mock('@/lib/cowork/run/childCompaction', () => ({ childCompaction: compaction }))
vi.mock('@/lib/runningWindow', () => ({ runningWindow }))
vi.mock('@/lib/subagentChoice', async (orig) => {
  const actual = await orig<typeof import('../subagentChoice')>()
  return {
    ...actual,
    prepareChildChoice: async (input: Parameters<typeof actual.prepareChildChoice>[0]) => ({
      ...(await actual.prepareChildChoice(input)),
      ...(otherModel.current
        ? {
            model: {} as never,
            modelId: otherModel.current.id,
            providerId: otherModel.current.provider,
          }
        : {}),
    }),
  }
})
vi.mock('@/lib/coworkSubagent', async (orig) => ({
  ...(await orig<typeof import('../coworkSubagent')>()),
  runSubagent,
}))
vi.mock('@/lib/eventLog', () => ({ recordEvents: vi.fn() }))
vi.mock('@/lib/toolActivity', async (orig) => ({
  ...(await orig<typeof import('../toolActivity')>()),
  recordToolActivity: vi.fn(async () => {}),
}))

import { createChildRunner, type ChildRunnerEnv } from '../coworkChildRunner'
import { useCoworkActivity } from '@/hooks/useCoworkActivity'
import { emptyActivityState, taskIdFor } from '../coworkActivity'
import { abortSubagent, beginRun, endRun } from '../coworkRunner'
import type { SubagentEvents } from '../coworkSubagent'
import { useSubagentSettings } from '@/hooks/useSubagentSettings'
import { answerSubagent, useSubagentQuestions } from '../coworkSubagentQuestions'
import {
  __historyTesting,
  forgetSessionSubagents,
  MAX_REMEMBERED_SUBAGENTS,
  recallSubagent,
  rememberedSubagentIds,
  rememberSubagent,
} from '../coworkSubagentHistory'

const defs = [
  {
    name: 'explorer',
    description: 'reads',
    system_prompt: 'You explore.',
    allowed_tools: null,
    model: null,
    scope: 'builtin' as const,
  },
]

const SID = 's1'
const RUN = 'run-1'
const id = (callId: string) => taskIdFor(SID, RUN, callId)
const task = (callId: string) => useCoworkActivity.getState().tasks[id(callId)]

function env(over: Partial<ChildRunnerEnv> = {}): ChildRunnerEnv {
  const controller = new AbortController()
  return {
    sessionId: SID,
    runId: RUN,
    run: { sessionId: SID, runId: RUN, title: 'ask' },
    modelId: 'qwen',
    definitions: defs,
    signal: controller.signal,
    model: () => ({}) as never,
    providerOptions: () => undefined,
    parentTools: () => ({ read: {} }) as never,
    anchorMessageId: () => undefined,
    setup: () => ({
      system: { workspacePath: '/ws', readOnlyFolder: null, bashAvailable: false },
      dispatch: vi.fn(async () => ({ output: 'ok' })),
      activity: () => ({ session: SID, run: RUN, agent: 'explorer' }) as never,
    }),
    ...over,
  }
}

beforeEach(() => {
  runSubagent.mockReset()
  useCoworkActivity.setState({ ...emptyActivityState() })
  beginRun(SID, RUN, new AbortController())
  useSubagentSettings.getState().reset()
})

/** Drives the events a real child would emit, then answers. */
const answers = (output: string, extra: Record<string, unknown> = {}) =>
  runSubagent.mockImplementation(async (opts: { events: SubagentEvents }) => {
    opts.events.onStart()
    opts.events.onInner({ type: 'tool_call', id: 't1', name: 'read', args: { path: 'a' } })
    opts.events.onInner({ type: 'tool_result', id: 't1', content: 'body', is_error: false })
    opts.events.onEnd({ total_tokens: 40 })
    return { output, usage: null, sessionTokens: 0, ...extra }
  })

describe('createChildRunner', () => {
  it('refuses an unknown subagent and a missing model without recording anything', async () => {
    const run = createChildRunner(env())
    const unknown = await run('c1', { subagent_name: 'nope', description: 'd' })
    expect(unknown.isError).toBe(true)
    expect(unknown.output).toContain('unknown subagent')

    const noModel = await createChildRunner(env({ model: () => null }))('c2', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(noModel.output).toContain('no model is loaded')
    expect(Object.keys(useCoworkActivity.getState().tasks)).toHaveLength(0)
    expect(runSubagent).not.toHaveBeenCalled()
  })

  it('records the dispatch, streams the trace into the record, and settles done', async () => {
    answers('the answer')
    const out = await createChildRunner(env())('c1', { subagent_name: 'explorer', description: 'find it' })
    expect(out.output).toContain('the answer')
    expect(out.output).toContain('<subagent-output agent="explorer">')
    expect(out.isError).toBeUndefined()
    expect(task('c1')).toMatchObject({
      kind: 'agent',
      status: 'done',
      agentName: 'explorer',
      description: 'find it',
      model: 'qwen',
      output: 'the answer',
      toolCount: 1,
      usage: { total_tokens: 40 },
    })
    // No transcript lane was given, so the trace came from the runner itself.
    expect(task('c1').transcript?.[0]).toMatchObject({ role: 'tool', name: 'read', result: 'body' })
    expect(task('c1').background).toBeUndefined()
  })

  it('marks a background request and a team member as background tasks', async () => {
    answers('x')
    await createChildRunner(env())('bg', { subagent_name: 'explorer', description: 'd', background: true })
    await createChildRunner(env())('member', { subagent_name: 'explorer', description: 'd' }, undefined, 'team-row')
    expect(task('bg').background).toBe(true)
    expect(task('member').background).toBe(true)
    expect(task('member').parentTaskId).toBe('team-row')
  })

  it('records the checkout an isolated child works in, on its own record, so its row can lead to the review', async () => {
    answers('x')
    const destination = { ownerId: 'o', path: 'C:/wt/one', branch: 'jan/cowork/one', baseSha: 'abc', grantId: 'g' }
    await createChildRunner(env())('c1:one', { subagent_name: 'explorer', description: 'd' }, undefined, 'team-row', destination as never, 'one')
    expect(useCoworkActivity.getState().tasks[id('c1:one')].checkout).toEqual({
      path: 'C:/wt/one',
      branch: 'jan/cowork/one',
      taskId: 'one',
    })
    // A child that shares the folder records none.
    await createChildRunner(env())('c2', { subagent_name: 'explorer', description: 'd' })
    expect(task('c2').checkout).toBeUndefined()
  })

  it('records an error result as an error, and flags a cut or step-limited answer', async () => {
    answers('partial', { isError: true, capped: true, stoppedAtLimit: true, full: 'partial+' })
    const out = await createChildRunner(env())('c1', { subagent_name: 'explorer', description: 'd' })
    expect(out).toMatchObject({ isError: true, full: 'partial+' })
    expect(task('c1')).toMatchObject({ status: 'error', resultCapped: true, stoppedAtLimit: true })
  })

  it('settles a child that throws, and lets the throw through', async () => {
    runSubagent.mockRejectedValue(new Error('boom'))
    await expect(
      createChildRunner(env())('c1', { subagent_name: 'explorer', description: 'd' })
    ).rejects.toThrow('boom')
    expect(task('c1').status).toBe('error')
  })

  it('stops through the registered handle and records cancelled, not failed', async () => {
    runSubagent.mockImplementation(async (opts: { signal: AbortSignal }) => {
      expect(abortSubagent(SID, id('c1'), 'cancelled')).toBe(true)
      expect(opts.signal.aborted).toBe(true)
      return { output: '(the subagent was cancelled)', isError: true, usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env())('c1', { subagent_name: 'explorer', description: 'd' })
    expect(task('c1').status).toBe('cancelled')
  })

  it('stops every child when the run’s signal aborts, and a team’s signal stops one', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    runSubagent.mockImplementation(async (opts: { signal: AbortSignal }) => {
      seen = opts.signal
      controller.abort()
      return { output: 'x', isError: true, usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env({ signal: controller.signal }))('c1', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(seen?.aborted).toBe(true)

    const team = new AbortController()
    team.abort()
    runSubagent.mockImplementation(async (opts: { signal: AbortSignal }) => {
      seen = opts.signal
      return { output: 'x', isError: true, usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env())('c2', { subagent_name: 'explorer', description: 'd' }, team.signal)
    expect(seen?.aborted).toBe(true)
  })

  it('removes its listener from a team signal when the child finishes', async () => {
    const team = new AbortController()
    const add = vi.spyOn(team.signal, 'addEventListener')
    const remove = vi.spyOn(team.signal, 'removeEventListener')
    runSubagent.mockImplementation(async () => ({
      output: 'x',
      isError: false,
      usage: null,
      sessionTokens: 0,
    }))
    await createChildRunner(env())('c3', { subagent_name: 'explorer', description: 'd' }, team.signal)
    const added = add.mock.calls.find((c) => c[0] === 'abort')
    expect(added).toBeDefined()
    expect(remove).toHaveBeenCalledWith('abort', added![1])
  })

  it('records a queued child with its position, and reports usage to a surface that keeps a budget', async () => {
    const onUsage = vi.fn()
    runSubagent.mockImplementation(async (opts: { events: SubagentEvents }) => {
      opts.events.onQueued(2)
      expect(task('c1')).toMatchObject({ status: 'queued', waiting: 2 })
      opts.events.onStart()
      opts.events.onEnd({ total_tokens: 99 })
      return { output: 'x', usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env({ onUsage }))('c1', { subagent_name: 'explorer', description: 'd' })
    expect(onUsage).toHaveBeenCalledWith({ total_tokens: 99 })
  })

  it('uses the transcript lane when a surface keeps one, and passes the step budget on', async () => {
    const lane = {
      queue: vi.fn(),
      start: vi.fn(),
      inner: vi.fn(),
      turns: vi.fn(() => [{ role: 'assistant' as const, content: 'from the lane' }]),
      end: vi.fn(),
      attach: vi.fn(),
    }
    answers('done')
    await createChildRunner(env({ lane, maxSteps: 7 }))('c1', { subagent_name: 'explorer', description: 'd' })
    expect(lane.start).toHaveBeenCalledWith('c1', 'explorer')
    expect(lane.inner).toHaveBeenCalledTimes(2)
    expect(lane.attach).toHaveBeenCalledWith('c1', 'done')
    expect(task('c1').transcript).toEqual([{ role: 'assistant', content: 'from the lane' }])
    expect(runSubagent.mock.calls[0][0].maxSteps).toBe(7)
  })

  it('lets go of its stop handle afterwards', async () => {
    answers('x')
    await createChildRunner(env())('c1', { subagent_name: 'explorer', description: 'd' })
    expect(abortSubagent(SID, id('c1'))).toBe(false)
    endRun(SID, RUN)
  })

  it('titles the row by the errand, not the role', async () => {
    answers('x')
    const run = createChildRunner(env())
    await run('a', { subagent_name: 'explorer', description: 'Survey the radar package. Then list its tests.' })
    await run('b', { subagent_name: 'explorer', description: 'Survey the rooms engine.', title: 'Rooms engine' })
    await run('c', { subagent_name: 'explorer', description: '   ' })
    expect(task('a').title).toBe('Survey the radar package')
    expect(task('b').title).toBe('Rooms engine')
    expect(task('a').agentName).toBe('explorer')
    expect(task('c').title).toBe('explorer')
  })

  it('applies the Subagents settings to the child and records what it used, without touching its tools', async () => {
    answers('x')
    useSubagentSettings.getState().setGlobal('workProfile', 'review')
    const parentTools = { read: {}, bash: {} } as never
    await createChildRunner(env({ parentTools: () => parentTools }))('s', { subagent_name: 'explorer', description: 'd' })
    const opts = runSubagent.mock.calls[0][0]
    expect(opts.extraSystem?.join('\n')).toContain('Review')
    expect(opts.extraSystem?.join('\n')).toContain('does not change which tools')
    // The child still gets exactly the parent's tools and definition allowlist.
    expect(opts.parentTools).toBe(parentTools)
    expect(opts.resolved.allowedTools).toBeNull()
    expect(task('s').profile).toBe('Review')
  })

  it('a child never gets tools beyond its parent, whatever the settings say', async () => {
    answers('x')
    useSubagentSettings.getState().setGlobal('workProfile', 'execute')
    useSubagentSettings.getState().setRole('explorer', 'assistantId', 'jan')
    const narrow = [{ ...defs[0], allowed_tools: ['read', 'bash'] }]
    await createChildRunner(env({ definitions: narrow, parentTools: () => ({ read: {} }) as never }))('n', {
      subagent_name: 'explorer',
      description: 'd',
    })
    // `bash` is outside the parent's tools, so it is intersected away: the
    // settings add a prompt block and nothing else.
    expect(runSubagent.mock.calls[0][0].resolved.allowedTools).toEqual(['read'])
  })
})

// Every tool of the run, some 10K tokens of them, went to each subagent: on a
// model running in 16K it was refused before it had done anything.
describe('a subagent on a small window', () => {
  const all = { read: {}, write: {}, bash: {}, docker: {}, browser: {}, git: {}, memory_write: {} }
  const small = (over: Partial<ChildRunnerEnv> = {}) =>
    env({
      parentTools: () => all as never,
      window: () => 16_384,
      neededGroups: () => [],
      ...over,
    })
  const given = () => Object.keys(runSubagent.mock.calls.at(-1)![0].parentTools)
  beforeEach(() => {
    answers('x')
    compaction.mockClear()
    runningWindow.mockReset()
    runningWindow.mockResolvedValue(null)
    otherModel.current = null
  })
  afterEach(() => {
    otherModel.current = null
  })

  it('starts with the core tools and those its task calls for', async () => {
    await createChildRunner(small())('a', {
      subagent_name: 'explorer',
      description: 'Commit the change and push the branch',
    })
    expect(given()).toEqual(['read', 'write', 'bash', 'git'])
  })

  it('keeps what the run itself works with', async () => {
    await createChildRunner(small({ neededGroups: () => ['devops'] }))('b', {
      subagent_name: 'explorer',
      description: 'See why the web service does not start',
    })
    expect(given()).toEqual(['read', 'write', 'bash', 'docker'])
  })

  it('keeps every tool its definition or the call names', async () => {
    const definitions = [{ ...defs[0], allowed_tools: ['read', 'browser'] }]
    await createChildRunner(small({ definitions }))('c', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(given()).toEqual(Object.keys(all))
    await createChildRunner(small())('d', {
      subagent_name: 'explorer',
      description: 'd',
      allowed_tools: ['read', 'docker'],
    })
    expect(given()).toEqual(Object.keys(all))
  })

  it('gets them all where they fit, or on a surface that has few to start with', async () => {
    await createChildRunner(small({ window: () => 200_000 }))('e', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(given()).toEqual(Object.keys(all))
    await createChildRunner(small({ neededGroups: undefined }))('f', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(given()).toEqual(Object.keys(all))
  })

  it('goes by the window of its own model, when it runs on another one', async () => {
    otherModel.current = { provider: 'mine', id: 'tiny' }
    runningWindow.mockResolvedValue(8_192)
    await createChildRunner(small({ window: () => 200_000 }))('g', {
      subagent_name: 'explorer',
      description: 'd',
    })
    expect(runningWindow).toHaveBeenCalledWith('mine', 'tiny', expect.any(AbortSignal))
    expect(given()).toEqual(['read', 'write', 'bash'])
    expect(compaction).toHaveBeenCalledWith(expect.objectContaining({ window: 8_192 }))
  })

  it('goes without what there is no room for, and first without what only the run needs', async () => {
    const sized = (tokens: number) => ({ description: 'x'.repeat(tokens * 3.5) })
    const tools = { read: sized(500), bash: sized(1_000), git: sized(6_000), docker: sized(5_000) }
    await createChildRunner(
      small({ parentTools: () => tools as never, neededGroups: () => ['devops'] })
    )('h', { subagent_name: 'explorer', description: 'Commit the change and push the branch' })
    expect(given()).toEqual(['read', 'bash', 'git'])
  })
})

describe('per-agent options in the child runner', () => {
  const withOptions = (over: Record<string, unknown>) => [
    { ...defs[0], name: 'tuned', ...over },
  ]
  const setupWithInstructions: ChildRunnerEnv['setup'] = () => ({
    system: {
      workspacePath: '/ws',
      readOnlyFolder: null,
      bashAvailable: false,
      projectInstructions: 'be careful',
      compatInstructions: [{ name: 'CLAUDE.md', content: 'x' }],
    },
    dispatch: vi.fn(async () => ({ output: 'ok' })),
    activity: () => ({ session: SID, run: RUN, agent: 'tuned' }) as never,
  })

  it('prepends the initial_prompt to the delegation, but not to a resumed follow-up', async () => {
    answers('done', { messages: [] })
    const run = createChildRunner(env({ definitions: withOptions({ initial_prompt: 'Start with X.' }) }))
    await run('c1', { subagent_name: 'tuned', description: 'look at Y' })
    expect(runSubagent.mock.calls[0][0].description).toBe('Start with X.\n\nlook at Y')
    await run('c2', { subagent_name: 'tuned', description: 'and Z', resume_agent_id: 'c1' })
    expect(runSubagent.mock.calls[1][0].description).toBe('and Z')
  })

  it('hands a definition with omit_instructions no project instructions', async () => {
    answers('done')
    await createChildRunner(
      env({ definitions: withOptions({ omit_instructions: true }), setup: setupWithInstructions })
    )('c1', { subagent_name: 'tuned', description: 'd' })
    expect(runSubagent.mock.calls[0][0].system).toMatchObject({
      projectInstructions: null,
      compatInstructions: [],
    })
  })

  it('keeps the parent’s instructions for a definition that does not omit them', async () => {
    answers('done')
    await createChildRunner(env({ definitions: withOptions({}), setup: setupWithInstructions }))(
      'c1',
      { subagent_name: 'tuned', description: 'd' }
    )
    expect(runSubagent.mock.calls[0][0].system).toMatchObject({
      projectInstructions: 'be careful',
      compatInstructions: [{ name: 'CLAUDE.md', content: 'x' }],
    })
  })
})

describe('resuming a finished subagent', () => {
  const history = [
    { id: 'sub-user-0', role: 'user', parts: [{ type: 'text', text: 'first brief' }] },
    { id: 'sub-asst-1', role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
  ]

  beforeEach(() => __historyTesting.reset())

  it('tells the parent the agent id, and a follow-up continues that conversation', async () => {
    answers('first answer', { messages: history })
    const first = await createChildRunner(env())('c1', {
      subagent_name: 'explorer',
      description: 'first brief',
    })
    expect(first.output).toContain('first answer')
    expect(first.output).toContain('resume_agent_id: "c1"')

    answers('second answer', { messages: [...history, { id: 'x', role: 'user', parts: [] }] })
    const second = await createChildRunner(env())('c2', {
      subagent_name: 'ignored',
      description: 'and what about b?',
      resume_agent_id: 'c1',
    })
    const call = runSubagent.mock.calls.at(-1)?.[0]
    expect(call.history).toEqual(history)
    expect(call.description).toBe('and what about b?')
    expect(call.resolved.name).toBe('explorer')
    // The id stays the one the parent already has.
    expect(second.output).toContain('resume_agent_id: "c1"')
  })

  it('refuses an id it does not know, without starting anything', async () => {
    const out = await createChildRunner(env())('c3', {
      subagent_name: 'explorer',
      description: 'follow up',
      resume_agent_id: 'nope',
    })
    expect(out.isError).toBe(true)
    expect(out.output).toContain("no finished subagent has the id 'nope'")
    expect(runSubagent).not.toHaveBeenCalled()
  })

  it('does not offer a resume for a failed run or a team member', async () => {
    answers('x')
    const none = await createChildRunner(env())('c4', { subagent_name: 'explorer', description: 'd' })
    expect(none.output).toContain('x')
    expect(none.output).not.toContain('resume_agent_id')
    answers('y', { messages: history })
    const member = await createChildRunner(env())('c5', { subagent_name: 'explorer', description: 'd' }, undefined, 'team-row')
    expect(member.output).toContain('y')
    expect(member.output).not.toContain('resume_agent_id')
  })

  it('remembers at most a bounded number per session and forgets a deleted session', () => {
    for (let i = 0; i < MAX_REMEMBERED_SUBAGENTS + 3; i++) {
      rememberSubagent('s9', `a${i}`, { name: 'explorer', messages: [] })
    }
    expect(rememberedSubagentIds('s9')).toHaveLength(MAX_REMEMBERED_SUBAGENTS)
    expect(recallSubagent('s9', 'a0')).toBeUndefined()
    expect(recallSubagent('s9', `a${MAX_REMEMBERED_SUBAGENTS + 2}`)).toBeDefined()
    forgetSessionSubagents('s9')
    expect(rememberedSubagentIds('s9')).toEqual([])
  })
})

describe('a background child asking its parent', () => {
  it('gets ask_parent, and the answer comes back as the tool result', async () => {
    let result: { output: string } | undefined
    runSubagent.mockImplementation(async (opts: any) => {
      expect(Object.keys(opts.extraTools)).toEqual(['ask_parent'])
      const pending = opts.dispatch(
        { toolCallId: 'x1', toolName: 'ask_parent', input: { question: 'a or b?' } },
        new AbortController().signal
      )
      const [q] = useSubagentQuestions.getState().questions
      answerSubagent(SID, { question_id: q.id, answer: 'b' })
      result = await pending
      return { output: 'done', usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env())('bgq', {
      subagent_name: 'explorer',
      description: 'd',
      background: true,
    })
    expect(result?.output).toContain('The parent agent answered')
    expect(result?.output).toContain('answered')
  })

  it('does not offer ask_parent to a foreground child or a team member', async () => {
    runSubagent.mockImplementation(async (opts: any) => {
      expect(opts.extraTools).toBeUndefined()
      return { output: 'done', usage: null, sessionTokens: 0 }
    })
    await createChildRunner(env())('fg', { subagent_name: 'explorer', description: 'd' })
    await createChildRunner(env())('tm', { subagent_name: 'explorer', description: 'd', background: true }, undefined, 'team-row')
    expect(runSubagent).toHaveBeenCalledTimes(2)
  })
})

describe('forked subagent', () => {
  const forkEnv = () =>
    env({ fork: { history: () => [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'earlier' }] }] as never, system: () => 'PARENT SYSTEM' } })

  it('starts from a copy of the parent conversation and its system prompt, on its model', async () => {
    answers('forked answer')
    const out = await createChildRunner(forkEnv())('f1', { subagent_name: 'fork', description: 'continue', fork: true })
    const opts = runSubagent.mock.calls.at(-1)![0]
    expect(opts.systemOverride).toBe('PARENT SYSTEM')
    expect(opts.history).toHaveLength(1)
    expect(opts.description).toBe('continue')
    // The child cannot spawn, whatever the depth setting says.
    expect(opts.spawn).toEqual({ depth: 1, maxDepth: 1 })
    expect(out.output).toContain('forked answer')
    // Not resumable: nothing is remembered for a follow-up.
    expect(out.output).not.toContain('resume_agent_id')
  })
  it('refuses where it cannot fork, in the background, in a team, nested, or with a custom prompt', async () => {
    const run = createChildRunner(forkEnv())
    const req = { subagent_name: 'fork', description: 'd', fork: true as const }
    expect((await createChildRunner(env())('a', req)).output).toContain('not available')
    expect((await run('b', { ...req, background: true })).output).toContain('foreground only')
    expect((await run('c', req, undefined, 'team-row')).output).toContain('foreground only')
    expect((await run('d', req, undefined, undefined, undefined, undefined, 1)).output).toContain('cannot fork')
    expect((await run('e', { ...req, system_prompt: 'x' })).output).toContain('inherits')
    expect(runSubagent).not.toHaveBeenCalled()
  })
})
