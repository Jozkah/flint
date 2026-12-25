/**
 * `git_read`, the read half of `git`, reaches a read-only child and nobody
 * else: a parent that holds `git` lends it, and only to a child whose own
 * allowlist names it.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { Tool } from 'ai'
import { GIT_READ_TOOL_NAME, recordChildSchemas, withGitRead } from '../gitRead'
import { resolveSubagent, subagentTools, parentToolNames } from '../coworkSubagent'
import type { SubagentDefinition } from '../coworkSubagentRegistry'

const schema = (name: string) => ({
  type: 'function' as const,
  function: { name, description: `${name} desc`, parameters: { type: 'object' } },
})
const pool = (...names: string[]) =>
  Object.fromEntries(names.map((n) => [n, {} as Tool])) as Record<string, Tool>

beforeEach(() => recordChildSchemas([schema(GIT_READ_TOOL_NAME)]))

describe('withGitRead', () => {
  it('lends git_read to the children of a run that holds git', () => {
    const out = withGitRead(pool('read', 'git'))
    expect(Object.keys(out)).toEqual(['read', 'git', 'git_read'])
    expect(out.git_read.description).toBe('git_read desc')
  })

  it('has nothing to lend when the run does not hold git', () => {
    expect(Object.keys(withGitRead(pool('read', 'bash')))).toEqual(['read', 'bash'])
  })

  it('takes the word of a surface whose child pool never holds git itself', () => {
    expect(Object.keys(withGitRead(pool('read'), true))).toEqual(['read', 'git_read'])
    expect(Object.keys(withGitRead(pool('read', 'git'), false))).toEqual(['read', 'git'])
  })

  it('offers nothing the backend did not advertise for children', () => {
    recordChildSchemas([])
    expect(Object.keys(withGitRead(pool('git')))).toEqual(['git'])
    recordChildSchemas(undefined)
    expect(Object.keys(withGitRead(pool('git')))).toEqual(['git'])
    recordChildSchemas([schema('bash')])
    expect(Object.keys(withGitRead(pool('git')))).toEqual(['git'])
  })
})

describe('which children get git_read', () => {
  const definition = (over: Partial<SubagentDefinition>): SubagentDefinition => ({
    name: 'reviewer',
    description: 'reviews',
    system_prompt: 'You review.',
    allowed_tools: ['read', 'git_read'],
    model: null,
    scope: 'builtin',
    ...over,
  })
  const given = (def: SubagentDefinition, parent: Record<string, Tool>) => {
    const r = resolveSubagent({ subagent_name: def.name, description: 'x' }, [def], parentToolNames(parent))
    if ('error' in r) throw new Error(r.error)
    return Object.keys(subagentTools(parent, r.allowedTools))
  }

  it('a role whose allowlist names it, when the parent holds git', () => {
    expect(given(definition({}), withGitRead(pool('read', 'write', 'git')))).toEqual(['read', 'git_read'])
    expect(given(definition({}), withGitRead(pool('read', 'write')))).toEqual(['read'])
  })

  it('not a child that inherits: it holds the parent’s own set and no more', () => {
    const parent = withGitRead(pool('read', 'git'))
    expect(given(definition({ allowed_tools: null }), parent)).toEqual(['read', 'git'])
    expect(Object.keys(subagentTools(parent, null))).toEqual(['read', 'git'])
  })

  it('not a child whose definition takes git away', () => {
    const parent = withGitRead(pool('read', 'git'))
    expect(given(definition({ allowed_tools: null, disallowed_tools: ['git'] }), parent)).toEqual(['read'])
  })
})
