/**
 * An MCP tool reports failure with `isError: true` and its message in
 * `content` (text blocks), not with an `error` field. Chat recorded such a
 * call as a success, so its card read "Used 1 tool" and the empty-run fallback
 * could not name the failure. This is the text to show for one, or undefined
 * when the result is not a failure.
 */
export function mcpFailureText(result: {
  error?: unknown
  isError?: unknown
  content?: unknown
}): string | undefined {
  const text = failureText(result)
  return text === undefined ? undefined : withFolderHint(text)
}

/**
 * Said after a filesystem MCP server's "path outside allowed directories".
 * Such a server keeps the folders in its own arguments: a `request_access`
 * grant reaches Flint's own tools, not it, so a model that was just granted a
 * folder retried the server with the same path, then with its resolved path,
 * and gave up (Discord report). Point it at the tools that honour the grant.
 */
export const MCP_FOLDER_HINT =
  ' This MCP server only reaches the folders in its own configuration, and a request_access grant does not extend it. ' +
  'For a folder the user granted you, use the built-in read, ls, glob, grep or bash tools instead. ' +
  'If the user wants this server to reach it, they add the folder to its arguments in Settings > MCP Servers.'

const OUTSIDE_ALLOWED = /path outside allowed directories/i

function withFolderHint(text: string): string {
  return OUTSIDE_ALLOWED.test(text) && !text.includes(MCP_FOLDER_HINT)
    ? `${text}${MCP_FOLDER_HINT}`
    : text
}

function failureText(result: {
  error?: unknown
  isError?: unknown
  content?: unknown
}): string | undefined {
  if (result.error) return String(result.error)
  if (result.isError !== true) return undefined
  const { content } = result
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const text = content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .filter((t) => t.trim())
      .join('\n')
    if (text) return text
  }
  return content === undefined || content === null || content === ''
    ? 'The tool reported an error with no message.'
    : JSON.stringify(content)
}
