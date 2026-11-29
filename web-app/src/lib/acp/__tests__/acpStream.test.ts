import { describe, expect, it, vi } from 'vitest'
import type { Channel } from '@tauri-apps/api/core'
import type { UIMessageChunk } from 'ai'
import { acpStream, agentConfigOf, type AcpBackend } from '@/lib/acp/acpStream'
import type { AcpEvent } from '@/lib/acp/acpChunks'

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class {
    onmessage: (e: unknown) => void = () => {}
  },
  invoke: vi.fn(),
}))

type FakeChannel = { onmessage: (e: AcpEvent) => void }

function harness() {
  const channel: FakeChannel = { onmessage: () => {} }
  let resolvePrompt: (v: unknown) => void = () => {}
  let rejectPrompt: (e: unknown) => void = () => {}
  const backend: AcpBackend = {
    prompt: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          resolvePrompt = resolve
          rejectPrompt = reject
        })
    ),
    cancel: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  }
  return {
    channel,
    backend,
    resolve: (v: unknown) => resolvePrompt(v),
    reject: (e: unknown) => rejectPrompt(e),
    makeChannel: () => channel as unknown as Channel<AcpEvent>,
  }
}

async function collect(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const out: UIMessageChunk[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return out
    out.push(value)
  }
}

const agent: AcpAgentSpec = { command: 'agent', args: ['--acp'], env: [] }

describe('acpStream', () => {
  it('streams one step and ends on the done event', async () => {
    const h = harness()
    const onReport = vi.fn()
    const stream = acpStream(
      { key: 'k', agent, text: 'hi', autoAllow: false, onPermission: async () => null, onReport },
      h.backend,
      h.makeChannel
    )
    const done = collect(stream)
    h.channel.onmessage({ type: 'session', sessionId: 's', fresh: true, model: 'Sonnet' })
    h.channel.onmessage({ type: 'text', text: 'hello' })
    h.channel.onmessage({ type: 'done', stopReason: 'end_turn' })
    h.resolve({ stopReason: 'end_turn' })
    const chunks = await done
    expect(chunks.map((c) => c.type)).toEqual([
      'start',
      'start-step',
      'text-start',
      'text-delta',
      'text-end',
      'finish-step',
      'finish',
    ])
    expect(onReport).toHaveBeenCalledWith({ agentName: undefined, model: 'Sonnet', effort: undefined })
    expect(h.backend.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'k',
        agent: { command: 'agent', args: ['--acp'], env: [] },
        text: 'hi',
        autoAllow: false,
        flintTools: false,
      }),
      h.channel
    )
  })

  it('turns a failed prompt into an error chunk', async () => {
    const h = harness()
    const stream = acpStream(
      { key: 'k', agent, text: 'hi', autoAllow: true, onPermission: async () => null },
      h.backend,
      h.makeChannel
    )
    const done = collect(stream)
    h.reject('The agent exited.')
    const chunks = await done
    expect(chunks[chunks.length - 1]).toEqual({ type: 'error', errorText: 'The agent exited.' })
  })

  it('answers a permission question with the person\'s choice', async () => {
    const h = harness()
    const onPermission = vi.fn(async () => 'yes')
    const stream = acpStream(
      { key: 'k', agent, text: 'hi', autoAllow: false, onPermission },
      h.backend,
      h.makeChannel
    )
    const done = collect(stream)
    h.channel.onmessage({
      type: 'permission',
      requestId: 'r1',
      title: 'Run ls',
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    })
    await vi.waitFor(() => expect(h.backend.reply).toHaveBeenCalledWith('k', 'r1', 'yes'))
    h.channel.onmessage({ type: 'done', stopReason: 'end_turn' })
    await done
  })

  it('cancels the agent when the chat stops', async () => {
    const h = harness()
    const controller = new AbortController()
    const stream = acpStream(
      { key: 'k', agent, text: 'hi', autoAllow: false, onPermission: async () => null, abortSignal: controller.signal },
      h.backend,
      h.makeChannel
    )
    const done = collect(stream)
    controller.abort()
    expect(h.backend.cancel).toHaveBeenCalledWith('k')
    h.channel.onmessage({ type: 'done', stopReason: 'cancelled' })
    const chunks = await done
    expect(chunks[chunks.length - 1]).toMatchObject({ type: 'finish' })
  })

  it('sends the surface folder in place of the agent folder', async () => {
    const h = harness()
    const stream = acpStream(
      {
        key: 'k',
        agent: { ...agent, cwd: '/agent-home' },
        cwd: '/repo',
        text: 'hi',
        autoAllow: true,
        onPermission: async () => null,
      },
      h.backend,
      h.makeChannel
    )
    const done = collect(stream)
    h.channel.onmessage({ type: 'done', stopReason: 'end_turn' })
    await done
    expect(h.backend.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/repo', autoAllow: true }),
      h.channel
    )
  })
})

describe('agentConfigOf', () => {
  it('passes the set model and drops a blank one', () => {
    expect(agentConfigOf({ ...agent, model: ' opencode/big-pickle ' })).toEqual({
      command: 'agent',
      args: ['--acp'],
      env: [],
      model: 'opencode/big-pickle',
    })
    expect(agentConfigOf({ ...agent, model: '  ' }).model).toBeUndefined()
  })
})
