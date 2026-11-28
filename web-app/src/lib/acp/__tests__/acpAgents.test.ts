import { describe, expect, it } from 'vitest'
import {
  acpAgentLabel,
  agentIdFor,
  draftFromModel,
  formatArgs,
  formatEnv,
  isAcpProvider,
  modelFromDraft,
  parseArgs,
  parseEnv,
} from '@/lib/acp/acpAgents'

describe('acpAgentLabel', () => {
  it('joins the agent, its model and its effort', () => {
    expect(
      acpAgentLabel('Claude Code', {
        command: 'x',
        args: [],
        env: [],
        reportedModel: 'Sonnet',
        reportedEffort: 'high',
      })
    ).toBe('Claude Code · Sonnet · high')
  })

  it('shows only what was reported', () => {
    expect(acpAgentLabel('OpenCode', { command: 'x', args: [], env: [] })).toBe('OpenCode')
    expect(
      acpAgentLabel('OpenCode', { command: 'x', args: [], env: [], reportedModel: 'gpt-5' })
    ).toBe('OpenCode · gpt-5')
  })
})

describe('argument and environment lines', () => {
  it('splits arguments and keeps quoted groups', () => {
    expect(parseArgs('acp --model "big one" \'x y\'')).toEqual(['acp', '--model', 'big one', 'x y'])
    expect(parseArgs('  ')).toEqual([])
  })

  it('round-trips arguments', () => {
    const args = ['a', 'b c', '']
    expect(parseArgs(formatArgs(args))).toEqual(args)
  })

  it('reads NAME=value lines and skips the rest', () => {
    expect(parseEnv('A=1\n# comment\n\nB = two=2\nbroken\n=x')).toEqual([
      { name: 'A', value: '1' },
      { name: 'B', value: ' two=2' },
    ])
    expect(formatEnv([{ name: 'A', value: '1' }])).toBe('A=1')
  })
})

describe('agent models', () => {
  it('mints unique ids from names', () => {
    expect(agentIdFor('Claude Code', [])).toBe('claude-code')
    expect(agentIdFor('Claude Code', ['claude-code'])).toBe('claude-code-2')
    expect(agentIdFor('!!!', [])).toBe('agent')
  })

  it('keeps the Flint tools choice through an edit, and leaves it off by default', () => {
    const draft = { id: 'a', name: 'A', command: 'a', args: [], env: [] }
    expect(modelFromDraft(draft).acp?.flintTools).toBeUndefined()
    const on = modelFromDraft({ ...draft, flintTools: true })
    expect(on.acp?.flintTools).toBe(true)
    expect(draftFromModel(on).flintTools).toBe(true)
  })

  it('keeps what the agent reported when edited', () => {
    const previous: Model = {
      id: 'cc',
      name: 'CC',
      acp: { command: 'old', args: [], env: [], reportedModel: 'Opus' },
    }
    const model = modelFromDraft(
      { id: 'cc', name: 'Claude Code', command: ' npx ', args: ['a'], env: [], cwd: ' ' },
      previous
    )
    expect(model.acp).toEqual({ command: 'npx', args: ['a'], env: [], cwd: undefined, reportedModel: 'Opus' })
    expect(model.displayName).toBe('Claude Code · Opus')
    expect(draftFromModel(model)).toMatchObject({ id: 'cc', name: 'Claude Code', command: 'npx' })
  })

  it('knows the provider', () => {
    expect(isAcpProvider('acp')).toBe(true)
    expect(isAcpProvider('openai')).toBe(false)
    expect(isAcpProvider(undefined)).toBe(false)
  })
})
