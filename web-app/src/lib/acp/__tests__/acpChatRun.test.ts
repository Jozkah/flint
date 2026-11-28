import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import { latestUserText, optionForAnswer } from '@/lib/acp/acpChatRun'

const options = [
  { optionId: 'ra', name: 'Never', kind: 'reject_always' },
  { optionId: 'aa', name: 'Always', kind: 'allow_always' },
  { optionId: 'ao', name: 'Once', kind: 'allow_once' },
  { optionId: 'ro', name: 'No', kind: 'reject_once' },
]

describe('optionForAnswer', () => {
  it('allows once, else always', () => {
    expect(optionForAnswer(options, true)).toBe('ao')
    expect(optionForAnswer(options.slice(0, 2), true)).toBe('aa')
  })

  it('rejects once, else always, else declines', () => {
    expect(optionForAnswer(options, false)).toBe('ro')
    expect(optionForAnswer(options.slice(0, 1), false)).toBe('ra')
    expect(optionForAnswer([], false)).toBeNull()
  })
})

describe('latestUserText', () => {
  it('reads the last user message', () => {
    const messages = [
      { id: '1', role: 'user', parts: [{ type: 'text', text: 'first' }] },
      { id: '2', role: 'assistant', parts: [{ type: 'text', text: 'reply' }] },
      { id: '3', role: 'user', parts: [{ type: 'text', text: ' second ' }] },
    ] as UIMessage[]
    expect(latestUserText(messages)).toBe('second')
    expect(latestUserText([])).toBe('')
  })
})
