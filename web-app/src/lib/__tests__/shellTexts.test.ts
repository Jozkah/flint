import { describe, expect, it } from 'vitest'
import { approvalPreviewText } from '@/lib/approvalPreview'
import { commandEditable } from '@/lib/commandEditable'
import { describePermissionRequest, requestSubject } from '@/lib/permissionRequest'
import { repeatCommandKey } from '@/lib/repeatedCommand'
import { shellTexts, writtenInput } from '@/lib/shellTexts'

const typed = { action: 'write', job_id: 'bash-0', input: 'npm publish\n' }

describe('text sent to a running job', () => {
  it('is found as the backend finds it', () => {
    // Rust trims every character Unicode calls white space; JavaScript leaves
    // U+0085 where it is.
    for (const action of ['write', ' write ', '\u0085write\u0085', '\u2003write\n']) {
      expect(writtenInput({ ...typed, action }), JSON.stringify(action)).toBe('npm publish\n')
    }
    expect(writtenInput({ ...typed, action: 'status' })).toBeUndefined()
    expect(writtenInput({ ...typed, input: ' \n' })).toBeUndefined()
    expect(writtenInput(undefined)).toBeUndefined()
    expect(shellTexts({ ...typed, command: 'ls' })).toEqual(['ls', 'npm publish\n'])
    expect(shellTexts({ command: 'ls', job_id: 'bash-0', input: 'x' })).toEqual(['ls'])
  })

  it('is what every approval card shows, beside a command too', () => {
    for (const input of [typed, { ...typed, command: 'ls' }]) {
      const request = describePermissionRequest({ toolName: 'bash', input })
      for (const shown of [
        requestSubject(input, request.resources, 'bash'),
        approvalPreviewText(input),
        request.resources.join('\n'),
      ]) {
        expect(shown).toContain('npm publish')
        expect(shown).toContain('bash-0')
      }
    }
    // Which of the two is used depends on whether the job is still known.
    expect(approvalPreviewText({ ...typed, command: 'rm -rf build' })).toContain('rm -rf build')
    expect(approvalPreviewText({ command: 'ls' })).toBe('ls')
  })

  it('cannot be approved by way of the command beside it', () => {
    const input = { ...typed, command: 'ls' }
    expect(repeatCommandKey('bash', input)).toBeNull()
    expect(repeatCommandKey('bash', { command: 'ls' })).not.toBeNull()
    expect(commandEditable({ toolName: 'bash', input })).toBe(false)
    expect(commandEditable({ toolName: 'bash', input: { command: 'ls' } })).toBe(true)
  })
})
