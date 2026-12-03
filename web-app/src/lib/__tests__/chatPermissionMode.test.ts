import { describe, it, expect } from 'vitest'
import {
  modeAnswersPending,
  resolvePermissionMode,
} from '@/lib/chatPermissionMode'

describe('resolvePermissionMode', () => {
  it('follows the default when the chat has no mode of its own', () => {
    expect(resolvePermissionMode('ask', {}, 't1')).toBe('ask')
    expect(resolvePermissionMode('auto-approve', { t2: 'bypass' }, 't1')).toBe(
      'auto-approve'
    )
    expect(resolvePermissionMode('bypass', undefined, undefined)).toBe('bypass')
  })

  it("uses the chat's own mode over the default, either way", () => {
    expect(resolvePermissionMode('ask', { t1: 'auto-approve' }, 't1')).toBe(
      'auto-approve'
    )
    expect(resolvePermissionMode('bypass', { t1: 'ask' }, 't1')).toBe('ask')
  })

  it('falls back to ask on junk', () => {
    expect(resolvePermissionMode(undefined, undefined, 't1')).toBe('ask')
    expect(
      resolvePermissionMode('yolo' as never, { t1: 'nope' as never }, 't1')
    ).toBe('ask')
  })
})

describe('modeAnswersPending', () => {
  const read = { toolName: 'read_text_file', serverName: 'filesystem' }
  const list = { toolName: 'list_directory', serverName: 'filesystem' }
  const write = { toolName: 'write_file', serverName: 'filesystem' }

  it('answers nothing in ask mode', () => {
    expect(modeAnswersPending('ask', read)).toBe(false)
  })

  it('answers read-only MCP calls in auto mode and leaves writes asking', () => {
    expect(modeAnswersPending('auto-approve', read)).toBe(true)
    expect(modeAnswersPending('auto-approve', list)).toBe(true)
    expect(modeAnswersPending('auto-approve', write)).toBe(false)
    expect(modeAnswersPending('auto-approve', { toolName: 'bash' })).toBe(false)
  })

  it('keeps hard gates asking in auto mode', () => {
    expect(modeAnswersPending('auto-approve', { ...read, alwaysAsk: true })).toBe(
      false
    )
    expect(
      modeAnswersPending('auto-approve', { toolName: 'write', secret: [{}] })
    ).toBe(false)
  })

  it('answers everything in bypass except questions and held cards', () => {
    expect(modeAnswersPending('bypass', write)).toBe(true)
    expect(modeAnswersPending('bypass', { ...read, alwaysAsk: true })).toBe(true)
    expect(modeAnswersPending('bypass', { ...read, choice: {} })).toBe(false)
    expect(modeAnswersPending('bypass', { ...read, held: 'gone' })).toBe(false)
  })
})
