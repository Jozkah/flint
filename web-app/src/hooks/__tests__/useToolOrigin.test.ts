import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useAppState } from '@/hooks/useAppState'
import { useToolOrigin } from '@/hooks/useToolOrigin'
import { useWebSearchChoice } from '@/hooks/useWebSearchChoice'
import { useWebSearchConfig } from '@/hooks/useWebSearchConfig'

describe('useToolOrigin', () => {
  beforeEach(() => {
    useWebSearchConfig.setState({ webSearchEnabled: true })
    useWebSearchChoice.setState({ byScope: { off: false } })
    useAppState.setState({
      tools: [{ name: 'web_search', server: 'my-search' }],
    } as never)
  })

  // A chat with web search switched off offers the server's own tool, so the
  // card must not credit the search to the built-in provider.
  it("credits a server's web_search in a chat that has web search off", () => {
    const { result } = renderHook(() => useToolOrigin('web_search', 'off'))
    expect(result.current).toEqual({ kind: 'mcp', detail: 'my-search' })
  })

  it('credits the built-in where web search is on', () => {
    const { result } = renderHook(() => useToolOrigin('web_search', 'other'))
    expect(result.current?.kind).toBe('web-search')
  })
})
