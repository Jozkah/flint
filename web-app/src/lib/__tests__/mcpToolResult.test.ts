import { describe, it, expect } from 'vitest'
import { MCP_FOLDER_HINT, mcpFailureText } from '../mcpToolResult'

describe('mcpFailureText', () => {
  it('is undefined for a result that did not fail', () => {
    expect(mcpFailureText({ content: [{ type: 'text', text: 'ok' }] })).toBeUndefined()
    expect(mcpFailureText({ isError: false, content: 'ok' })).toBeUndefined()
  })

  it('uses the error field when there is one', () => {
    expect(mcpFailureText({ error: 'boom', content: 'x' })).toBe('boom')
  })

  it('reads the text blocks of an isError result', () => {
    expect(
      mcpFailureText({
        isError: true,
        content: [
          { type: 'text', text: 'file not found' },
          { type: 'image', data: '..' },
          { type: 'text', text: 'path: /x' },
        ],
      })
    ).toBe('file not found\npath: /x')
    expect(mcpFailureText({ isError: true, content: ' denied ' })).toBe('denied')
  })

  it('still says something when the failure carries no text', () => {
    expect(mcpFailureText({ isError: true })).toBe('The tool reported an error with no message.')
    expect(mcpFailureText({ isError: true, content: [{ type: 'image' }] })).toBe(
      JSON.stringify([{ type: 'image' }])
    )
  })
  // Discord report: a filesystem server refused a folder the user had just
  // granted with request_access, and the model was not told why.
  it('says a filesystem server keeps its own folders, and what to use instead', () => {
    const text = mcpFailureText({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Error: Access denied - path outside allowed directories: /home/u/Music not in /home/u/AI',
        },
      ],
    })
    expect(text).toBe(
      'Error: Access denied - path outside allowed directories: /home/u/Music not in /home/u/AI' +
        MCP_FOLDER_HINT
    )
    expect(MCP_FOLDER_HINT).toMatch(/request_access grant does not extend it/)
    expect(MCP_FOLDER_HINT).toMatch(/built-in read, ls, glob, grep or bash/)
    // Any other failure is left as it was.
    expect(mcpFailureText({ isError: true, content: 'file not found' })).toBe('file not found')
  })
})
