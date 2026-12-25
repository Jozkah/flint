import { beforeEach, describe, expect, it, vi } from 'vitest'

const dispatchCoworkTool = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coworkDispatch', () => ({ dispatchCoworkTool }))

import { childRunnerOptions, type ChildRunnerOptionsContext } from '../childRunnerOptions'

const context = {
  sid: 's1',
  runId: '0-0-0-0-0',
  selectedModel: { id: 'm' },
  controller: new AbortController(),
  runAgents: [],
  runMode: 'ask',
  runReadRoot: 'C:/project',
  runGrant: 'grant',
  runExtraFolders: [],
  runWritableExtraFolders: [],
  workspacePath: 'C:/project',
  origins: { access: 'edit-folder', destination: 'repository' },
  runCompat: { components: [] },
  runReadFailures: new Map(),
  effective: { access: 'edit-folder' },
  runSkills: [],
} as unknown as ChildRunnerOptionsContext

const setup = (destination?: unknown) =>
  childRunnerOptions(context).setup(
    { name: 'explorer', source: 'builtin' } as never,
    destination as never,
    vi.fn() as never
  )

describe('childRunnerOptions', () => {
  beforeEach(() => dispatchCoworkTool.mockReset().mockResolvedValue({ output: 'ok' }))

  // Under the checkout's own id no chat shows the question, so nobody could
  // answer it.
  it("files the questions of a child in its own checkout under the session's chat", async () => {
    const child = setup({ ownerId: 's1--child-one', path: 'C:/wt/one', grantId: 'g' })
    await child.dispatch({ toolCallId: 'c1', toolName: 'bash', input: {} })
    expect(dispatchCoworkTool.mock.calls[0][1]).toMatchObject({
      sessionId: 's1--child-one',
      approvalThreadId: 's1',
    })
  })

  it('leaves a child in the shared folder as the session itself', async () => {
    await setup().dispatch({ toolCallId: 'c1', toolName: 'bash', input: {} })
    const ctx = dispatchCoworkTool.mock.calls[0][1]
    expect(ctx.sessionId).toBe('s1')
    expect(ctx.approvalThreadId).toBeUndefined()
  })
})
