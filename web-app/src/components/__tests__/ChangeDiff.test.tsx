import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { ChangeDiff, diffStat } from '../ChangeDiff'
import { summarizeTrace } from '@/lib/traceSummary'

const LF = [
  '@@ edit 1/1 @@',
  '    11 | int a;',
  '-   12 | int b;',
  '-   13 | int c;',
  '+   12 | int d;',
  '    13 | int e;',
].join('\n')

// The backend keeps a Windows file's `\r` at the end of each line it shows.
const CRLF = LF.split('\n')
  .map((line) => (line.startsWith('@@') ? line : `${line}\r`))
  .join('\n')

describe('a change diff of a file with Windows line endings', () => {
  it('counts the same lines as with Unix ones', () => {
    expect(diffStat(LF)).toEqual({ add: 1, del: 2 })
    expect(diffStat(CRLF)).toEqual({ add: 1, del: 2 })
  })

  it('gives the row the same counts as the summary above it', () => {
    const summary = summarizeTrace(
      [
        {
          type: 'tool-edit',
          state: 'output-available',
          toolCallId: 'c1',
          input: { path: 'hv.cpp' },
        },
      ],
      () => CRLF
    )
    const row = diffStat(CRLF)
    expect([summary.added, summary.removed]).toEqual([row.add, row.del])
  })

  it('shows its lines with numbers and signs, without the line ending', () => {
    const { container } = render(<ChangeDiff diff={CRLF} />)
    const { container: unix } = render(<ChangeDiff diff={LF} />)
    expect(container.innerHTML).toBe(unix.innerHTML)
    expect(screen.getAllByText('+')).toHaveLength(2)
  })
})
