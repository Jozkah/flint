import { describe, expect, it } from 'vitest'
import { invalidArgsMessage } from '../runnerToolArgs'

/** The words of the SDK for a call to a tool that was not sent. */
const unavailable = (tool: string, ...offered: string[]) =>
  `Model tried to call unavailable tool '${tool}'. Available tools: ${offered.join(', ')}.`

describe('a call to a tool that is held back', () => {
  it('is answered with how to load it', () => {
    const said = (tool: string) =>
      invalidArgsMessage(unavailable(tool, 'read', 'enable_tools'), '{}', true, tool)
    expect(said('git')).toContain('call `enable_tools` with {"groups": ["git"]}')
    expect(said('campaign_plan')).toContain('{"groups": ["campaign"]}')
  })

  it('is not where nothing can be loaded, or for a tool nobody has', () => {
    expect(invalidArgsMessage(unavailable('git', 'read'), '{}', true, 'git')).not.toContain(
      'enable_tools'
    )
    expect(
      invalidArgsMessage(unavailable('fly', 'read', 'enable_tools'), '{}', true, 'fly')
    ).not.toContain('groups')
  })
})
