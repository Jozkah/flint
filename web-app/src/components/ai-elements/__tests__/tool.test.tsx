import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const named =
        options?.tool ?? options?.server ?? options?.dir ?? options?.prefix
      return named ? `${key}:${named}` : key
    },
  }),
}))

const approvalState: {
  pending: Record<string, unknown>
  allowedOnceCommands: Record<string, string[]>
} = { pending: {}, allowedOnceCommands: {} }
const resolveApproval = vi.fn()
const chooseOption = vi.fn()
vi.mock('@/hooks/useToolApprovalRequests', async () => {
  const { repeatCommandKey } = await import('@/lib/repeatedCommand')
  const { planGitTool } = await import('@/lib/gitTool')
  return {
    canTemporarilyAllowGit: (
      toolName: string,
      input: unknown,
      threadIsEphemeral = false
    ) => {
      if (threadIsEphemeral || toolName !== 'git') return false
      const planned = planGitTool(input)
      return (
        planned.ok &&
        planned.plan.class === 'remote' &&
        planned.plan.destructive === undefined
      )
    },
    wasCommandAllowedOnce: (
      s: { allowedOnceCommands: Record<string, string[]> },
      threadId: string,
      toolName: string,
      input: unknown
    ) => {
      const key = repeatCommandKey(toolName, input)
      return key !== null && !!s.allowedOnceCommands[threadId]?.includes(key)
    },
    useToolApprovalRequests: (selector: (s: unknown) => unknown) =>
      selector({ ...approvalState, resolveApproval, chooseOption }),
    usePendingApprovalCount: (threadId?: string) =>
      Object.values(approvalState.pending).filter(
        (e) => (e as { threadId?: string }).threadId === threadId
      ).length,
  }
})

vi.mock('../code-block', () => ({
  CodeBlock: ({ code }: { code: string }) => (
    <pre data-testid="code-block">{code}</pre>
  ),
}))

vi.mock('@/containers/CopyButton', () => ({
  CopyButton: ({ text }: { text: string }) => (
    <button data-testid="copy" data-text={text} />
  ),
}))

import {
  Tool,
  ToolApprovalActions,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from '../tool'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'

const resolver = (input: string) => Promise.resolve(input)

// The approval mock is module state; leaving a pending entry behind would make
// every later header render as awaiting approval.
beforeEach(() => {
  approvalState.pending = {}
  approvalState.allowedOnceCommands = {}
  resolveApproval.mockClear()
})

const renderHeader = (props: Partial<React.ComponentProps<typeof ToolHeader>> = {}) =>
  render(
    <Tool state="output-available" toolCallId="tc1" messageId="m1">
      <ToolHeader
        title="read_file"
        type="tool-read_file"
        state="output-available"
        {...props}
      />
    </Tool>
  )

const renderApproval = (pending: Record<string, unknown>) => {
  approvalState.pending = pending
  return render(
    <Tool state="input-available" toolCallId="tc1" messageId="m1" defaultOpen>
      <ToolApprovalActions />
    </Tool>
  )
}

describe('ToolApprovalActions', () => {
  beforeEach(() => {
    resolveApproval.mockClear()
    approvalState.pending = {}
  })

  it('renders nothing when no approval is pending', () => {
    renderApproval({})
    expect(
      screen.queryByText('permissions:scope.deny')
    ).not.toBeInTheDocument()
  })

  // Trusting a server tool-by-tool is the same decision repeated, so "always"
  // offers the server rather than the single tool.
  it('offers to trust the whole server by name', () => {
    renderApproval({
      tc1: {
        toolCallId: 'tc1',
        toolName: 'create_issue',
        serverName: 'github',
        threadId: 't1',
      },
    })
    fireEvent.click(screen.getByTestId('approval-more-options'))
    expect(
      screen.getByText('permissions:scope.allowAlwaysServer:github')
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/permissions:scope.allowAlwaysTool/)
    ).not.toBeInTheDocument()
  })

  // AH-146: the change is on screen before anyone allows it.
  it('shows the change a file-changing call would make, before it is allowed', () => {
    renderApproval({
      tc1: {
        toolCallId: 'tc1',
        toolName: 'write',
        preview: '@@ overwrote file @@\n+    1 | hello',
      },
    })
    const shown = screen.getByTestId('approval-preview')
    expect(shown).toHaveTextContent('hello')
    expect(shown).toHaveAttribute(
      'aria-label',
      'tools:toolApproval.proposedChange'
    )
  })

  // A bash command the user already allowed once here comes back: the panel
  // says so, opens the broader options and marks "Allow in this
  // conversation". "Allow once" stays the filled answer and nothing is chosen.
  it('marks a repeated command and suggests allowing it for the conversation', () => {
    approvalState.allowedOnceCommands = { t1: ['bash\u0000ls -la'] }
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: '  ls -la\n' },
      },
    })
    expect(screen.getByTestId('approval-repeat-notice')).toHaveTextContent(
      'permissions:repeat.allowedOnceBefore'
    )
    const thread = screen
      .getByText('permissions:scope.allowThread')
      .closest('button')!
    const once = screen.getByText('permissions:scope.allowOnce').closest('button')!
    expect(thread).toHaveAttribute('data-suggested', 'true')
    expect(thread).not.toHaveAttribute('data-primary')
    expect(once).toHaveAttribute('data-primary', 'true')
    expect(screen.getByText('permissions:scope.deny').closest('button')).toHaveFocus()
    expect(resolveApproval).not.toHaveBeenCalled()
  })

  it('does not mark a different command, or the same one in another thread', () => {
    approvalState.allowedOnceCommands = { t1: ['bash\u0000ls -la'], t2: ['bash\u0000rm x'] }
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'rm x' },
      },
    })
    expect(screen.queryByTestId('approval-repeat-notice')).not.toBeInTheDocument()
    expect(screen.queryByTestId('approval-scope-menu')).not.toBeInTheDocument()
    expect(
      screen.getByText('permissions:scope.allowOnce').closest('button')
    ).toHaveAttribute('data-primary', 'true')
    expect(screen.getByText('permissions:scope.deny').closest('button')).toHaveFocus()
  })

  it('shows no diff for a call that has none', () => {
    renderApproval({ tc1: { toolCallId: 'tc1', toolName: 'bash' } })
    expect(screen.queryByTestId('approval-preview')).not.toBeInTheDocument()
  })

  it('falls back to the tool name when it has no server', () => {
    renderApproval({
      tc1: { toolCallId: 'tc1', toolName: 'do_thing', threadId: 't1' },
    })
    fireEvent.click(screen.getByTestId('approval-more-options'))
    expect(
      screen.getByText('permissions:scope.allowAlwaysTool:do_thing')
    ).toBeInTheDocument()
  })

  it('grants each scope the reader picked', () => {
    renderApproval({
      tc1: {
        toolCallId: 'tc1',
        toolName: 'create_issue',
        serverName: 'github',
        threadId: 't1',
      },
    })
    fireEvent.click(screen.getByText('permissions:scope.allowOnce'))
    fireEvent.click(screen.getByTestId('approval-more-options'))
    fireEvent.click(screen.getByText('permissions:scope.allowThread'))
    fireEvent.click(
      screen.getByText('permissions:scope.allowAlwaysServer:github')
    )
    fireEvent.click(screen.getByText('permissions:scope.deny'))
    expect(resolveApproval.mock.calls.map((c) => c[1])).toEqual([
      'allow-once',
      'allow-thread',
      'allow-always',
      'deny',
    ])
  })

  it('offers temporary all-git approval for a non-destructive remote git call', () => {
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'git',
        threadId: 't1',
        alwaysAsk: true,
        input: { args: ['push', 'origin', 'main'] },
      },
    })
    fireEvent.click(screen.getByTestId('approval-more-options'))
    const temporary = screen
      .getByText('permissions:scope.allowGitTemporary')
      .closest('button')!
    expect(temporary).toHaveAttribute('data-scope', 'allow-git-temporary')
    expect(screen.getByText('permissions:scope.allowGitTemporaryExplanation')).toBeInTheDocument()
    fireEvent.click(temporary)
    expect(resolveApproval).toHaveBeenCalledWith(
      'tc1',
      'allow-git-temporary',
      'r1'
    )
  })

  // A reflexive Enter must never widen a permission.
  it('starts focus on Deny, not on the broadest grant', () => {
    renderApproval({
      tc1: { toolCallId: 'tc1', toolName: 'bash', threadId: 't1' },
    })
    expect(document.activeElement).toHaveTextContent('permissions:scope.deny')
  })

  it('describes the call from its input and marks the broader scope', () => {
    renderApproval({
      tc1: {
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'npm test' },
      },
    })
    expect(screen.getByText('permissions:action.runCommand')).toBeInTheDocument()
    expect(screen.getByTestId('approval-subject')).toHaveTextContent('npm test')
    fireEvent.click(screen.getByTestId('approval-more-options'))
    expect(screen.getByText('permissions:scope.broader')).toBeInTheDocument()
  })

  // Style B: one panel naming the tool, the full command and the decision.
  it('renders the pending request as one action panel', () => {
    const long = 'git push -u origin feature/x && gh pr create --fill --title "a very long title"'
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        workspaceLabel: '/work/acme-weather',
        input: { command: long },
      },
    })
    const panel = screen.getByTestId('inline-approval-card')
    expect(panel).toHaveAttribute('data-approval-request', 'r1')
    expect(panel).toHaveAccessibleName('permissions:action.runCommandIn')
    expect(screen.getByText('tools:toolApproval.approvalNeeded')).toBeInTheDocument()
    expect(screen.getByTestId('approval-tool')).toHaveTextContent('bash')
    // The command in full, never the truncated resource.
    expect(screen.getByTestId('approval-subject').textContent).toBe(long)
    expect(screen.getByText('permissions:request.consequences')).toBeInTheDocument()
    // Nothing nested: no inner tool card or approval card border.
    expect(panel.querySelector('[data-slot="tool-card"]')).toBeNull()
  })

  it('keeps Allow once primary and lists broader scopes, explained and unchosen', () => {
    renderApproval({
      tc1: { requestId: 'r1', toolCallId: 'tc1', toolName: 'bash', threadId: 't1' },
    })
    const once = screen.getByText('permissions:scope.allowOnce').closest('button')!
    expect(once).toHaveAttribute('data-primary', 'true')
    expect(screen.queryByTestId('approval-scope-menu')).not.toBeInTheDocument()
    const more = screen.getByTestId('approval-more-options')
    expect(more).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    expect(more).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByTestId('approval-scope-menu')
    const scopes = Array.from(menu.querySelectorAll('button')).map((b) =>
      b.getAttribute('data-scope')
    )
    expect(scopes).toEqual(['allow-thread', 'allow-always'])
    for (const button of Array.from(menu.querySelectorAll('button'))) {
      expect(button).not.toHaveAttribute('data-primary')
      expect(button).not.toHaveAttribute('data-suggested')
      const describedBy = button.getAttribute('aria-describedby')!
      expect(document.getElementById(describedBy)?.textContent).toMatch(
        /permissions:scope\.(thread|alwaysTool)Explanation/
      )
    }
    expect(resolveApproval).not.toHaveBeenCalled()
  })

  it('shows permission details on request', () => {
    renderApproval({
      tc1: {
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'ls' },
      },
    })
    expect(screen.queryByText('permissions:request.technicalDetails')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('approval-details-toggle'))
    expect(screen.getByText('permissions:request.technicalDetails')).toBeInTheDocument()
  })

  it('keeps More options visible even when only this request can be allowed', () => {
    renderApproval({
      tc1: { toolCallId: 'tc1', toolName: 'bash', threadId: 't1', alwaysAsk: true },
    })
    const more = screen.getByTestId('approval-more-options')
    expect(more).toBeInTheDocument()
    fireEvent.click(more)
    expect(screen.getByTestId('approval-no-broader-options')).toHaveTextContent(
      'permissions:scope.noBroaderOptions'
    )
    fireEvent.click(screen.getByText('permissions:scope.allowOnce'))
    expect(resolveApproval).toHaveBeenCalledWith('tc1', 'allow-once', undefined)
  })

  describe('a write the credential scan stopped', () => {
    const secretRequest = {
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'write',
        threadId: 't1',
        alwaysAsk: true,
        input: { path: 'lib/env.ts', content: 'x' },
        secret: [
          {
            file: 'lib/env.ts',
            line: 2,
            rule: 'API key',
            snippet: 'export const k = "[redacted]"',
          },
        ],
      },
    }

    it('names the file, the line, the rule and the masked line', () => {
      renderApproval(secretRequest)
      expect(
        screen.getByRole('heading', { name: 'permissions:secretWrite.title' })
      ).toBeInTheDocument()
      expect(screen.getByTestId('secret-write-file')).toHaveTextContent(
        'lib/env.ts'
      )
      expect(screen.getByTestId('secret-write-line')).toHaveTextContent('2')
      expect(screen.getByTestId('secret-write-rule')).toHaveTextContent(
        'API key'
      )
      expect(screen.getByTestId('secret-write-snippet')).toHaveTextContent(
        'export const k = "[redacted]"'
      )
    })

    it('offers Write anyway and Deny, and no broader grant', () => {
      renderApproval(secretRequest)
      expect(
        screen.getByText('permissions:secretWrite.writeAnyway')
      ).toBeInTheDocument()
      expect(
        screen.queryByText('permissions:scope.allowOnce')
      ).not.toBeInTheDocument()
      expect(screen.getByText('permissions:scope.deny')).toBeInTheDocument()
      expect(
        screen.getByTestId('approval-deny-reason-toggle')
      ).toBeVisible()
      expect(screen.getByTestId('approval-more-options')).not.toBeVisible()
      expect(screen.queryByText(/allowAlways/)).not.toBeInTheDocument()
    })

    it('answers once for Write anyway, and no for Deny', () => {
      renderApproval(secretRequest)
      fireEvent.click(screen.getByText('permissions:secretWrite.writeAnyway'))
      expect(resolveApproval).toHaveBeenLastCalledWith(
        'tc1',
        'allow-once',
        'r1'
      )
      fireEvent.click(screen.getByText('permissions:scope.deny'))
      expect(resolveApproval).toHaveBeenLastCalledWith('tc1', 'deny', 'r1')
    })

    it('sends the reason typed with Deny with a reason', () => {
      renderApproval(secretRequest)
      fireEvent.click(screen.getByTestId('approval-deny-reason-toggle'))
      fireEvent.change(screen.getByRole('textbox'), {
        target: { value: 'it is a fixture, use the example key' },
      })
      fireEvent.click(screen.getByText('tools:toolApproval.denyAndSend'))
      expect(resolveApproval).toHaveBeenLastCalledWith(
        'tc1',
        'deny',
        'r1',
        'it is a fixture, use the example key'
      )
    })
  })

  it('announces how many requests wait in the thread, once', () => {
    renderApproval({
      tc1: { toolCallId: 'tc1', toolName: 'bash', threadId: 't1' },
      tc2: { toolCallId: 'tc2', toolName: 'write', threadId: 't1' },
      tc3: { toolCallId: 'tc3', toolName: 'write', threadId: 't2' },
    })
    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('permissions:pending.many')
  })
})

describe('ToolOutput refusal explanation', () => {
  it('explains a refusal with its next step', () => {
    renderOutput({
      output: undefined,
      errorText: "tool 'bash' is denied by policy",
    })
    const note = screen.getByTestId('permission-outcome')
    expect(note).toHaveTextContent('permissions:outcome.policy')
    expect(note).toHaveTextContent('permissions:outcome.policyNext')
  })

  it('adds nothing to an ordinary error', () => {
    renderOutput({ output: undefined, errorText: 'boom' })
    expect(screen.queryByTestId('permission-outcome')).not.toBeInTheDocument()
  })
})

describe('ToolHeader runtime state', () => {
  beforeEach(() => {
    useToolCallRuntime.getState().reset()
  })

  // A queued call and a running one are both `input-available`, so without the
  // queue the header claims every pending call is already running.
  it('says a call is queued until the executor reaches it', () => {
    useToolCallRuntime.getState().enqueue(['tc1'])
    renderHeader({ state: 'input-available' })
    expect(screen.getByText(/tools:toolCall.queued/)).toBeInTheDocument()
    expect(screen.queryByText(/tools:toolCall.running/)).not.toBeInTheDocument()
  })

  it('counts the calls waiting ahead of it', () => {
    useToolCallRuntime.getState().enqueue(['a', 'b', 'tc1'])
    renderHeader({ state: 'input-available' })
    expect(screen.getByText('tools:toolCall.queuedPosition')).toBeInTheDocument()
  })

  // "Used git" for a call that has not run yet read as finished work.
  it('does not describe a waiting call as done', () => {
    useToolCallRuntime.getState().enqueue(['a', 'tc1'])
    renderHeader({
      state: 'input-available',
      sentence: 'Used git',
      arg: '',
      input: { args: ['status', '--short'] },
    })
    expect(screen.getByText('git status --short')).toBeInTheDocument()
    expect(screen.getByText(/tools:toolCall.queued(?!Position)/)).toBeInTheDocument()
    expect(screen.queryByText('Used git')).not.toBeInTheDocument()
    act(() => useToolCallRuntime.getState().markRunning('tc1'))
    expect(screen.getByText('Used git')).toBeInTheDocument()
  })

  it('does not count calls waiting in another conversation', () => {
    useToolCallRuntime.getState().enqueue(['x', 'y'], 'other')
    useToolCallRuntime.getState().enqueue(['tc1'], 'this')
    renderHeader({ state: 'input-available' })
    expect(screen.getByText(/tools:toolCall.queued/)).toBeInTheDocument()
    expect(
      screen.queryByText('tools:toolCall.queuedPosition')
    ).not.toBeInTheDocument()
  })

  it('omits the position for the call that runs next', () => {
    useToolCallRuntime.getState().enqueue(['tc1', 'b'])
    renderHeader({ state: 'input-available' })
    expect(
      screen.queryByText('tools:toolCall.queuedPosition')
    ).not.toBeInTheDocument()
  })

  it('switches to running once the executor starts it', () => {
    useToolCallRuntime.getState().enqueue(['tc1'])
    useToolCallRuntime.getState().markRunning('tc1')
    renderHeader({ state: 'input-available' })
    expect(screen.getByText(/tools:toolCall.running/)).toBeInTheDocument()
  })

  it('says a question is waiting for the user, without a run timer', () => {
    const runtime = useToolCallRuntime.getState()
    runtime.enqueue(['tc1'])
    runtime.markRunning('tc1')
    vi.setSystemTime(Date.now() + 120_000)
    renderHeader({ title: 'ask', type: 'tool-ask', state: 'input-available' })
    expect(screen.getByText('common:waitingForYou')).toBeInTheDocument()
    expect(screen.queryByText(/tools:toolCall.running/)).not.toBeInTheDocument()
    expect(screen.queryByText(/common:duration/)).not.toBeInTheDocument()
  })

  it('shows how long a finished call took', () => {
    const runtime = useToolCallRuntime.getState()
    runtime.enqueue(['tc1'])
    runtime.markRunning('tc1')
    vi.setSystemTime(Date.now() + 5000)
    runtime.markSettled('tc1')
    renderHeader({ state: 'output-available' })
    expect(screen.getByText('common:duration.seconds')).toBeInTheDocument()
  })
})

describe('ToolHeader', () => {
  it('shows where the call came from', () => {
    renderHeader({ origin: 'filesystem' })
    expect(screen.getByText('filesystem')).toBeInTheDocument()
  })

  it('previews the arguments inline', () => {
    renderHeader({ input: { path: 'src/app.ts' } })
    expect(screen.getByText('path: src/app.ts')).toBeInTheDocument()
  })

  it('previews arguments that are still mid-stream', () => {
    renderHeader({ input: { path: 'src/ap' } })
    expect(screen.getByText('path: src/ap')).toBeInTheDocument()
  })

  it('renders no preview when there are no arguments', () => {
    renderHeader({ input: {} })
    expect(screen.getByText(/tools:toolCall.used/)).toBeInTheDocument()
  })
})

const renderInput = (input: unknown) =>
  render(
    <Tool state="input-available" toolCallId="tc1" messageId="m1" defaultOpen>
      <ToolContent>
        <ToolInput input={input} />
      </ToolContent>
    </Tool>
  )

describe('ToolInput', () => {
  it('renders object arguments as key/value rows', () => {
    renderInput({ path: 'src/app.ts', limit: 5 })
    expect(screen.getByText('path')).toBeInTheDocument()
    expect(screen.getByText('src/app.ts')).toBeInTheDocument()
    expect(screen.queryByTestId('code-block')).not.toBeInTheDocument()
  })

  it('toggles to raw JSON and back', () => {
    renderInput({ path: 'src/app.ts' })
    fireEvent.click(screen.getByText('tools:toolCall.viewRaw'))
    expect(screen.getByTestId('code-block')).toHaveTextContent('"path"')
    fireEvent.click(screen.getByText('tools:toolCall.viewTable'))
    expect(screen.queryByTestId('code-block')).not.toBeInTheDocument()
  })

  it('copies the pretty-printed arguments', () => {
    renderInput({ path: 'a.ts' })
    expect(screen.getByTestId('copy')).toHaveAttribute(
      'data-text',
      '{\n  "path": "a.ts"\n}'
    )
  })

  it('falls back to the raw block for non-object arguments', () => {
    renderInput('not json at all')
    expect(screen.getByTestId('code-block')).toHaveTextContent('not json at all')
    expect(screen.queryByText('tools:toolCall.viewRaw')).not.toBeInTheDocument()
  })
})

const renderOutput = (
  props: Partial<React.ComponentProps<typeof ToolOutput>> = {}
) =>
  render(
    <Tool state="output-available" toolCallId="tc1" messageId="m1" defaultOpen>
      <ToolContent>
        <ToolOutput
          output="short result"
          errorText={undefined}
          resolver={resolver}
          {...props}
        />
      </ToolContent>
    </Tool>
  )

describe('ToolOutput', () => {
  // janhq/jan#9547: an MCP image result is shown as the type it declares.
  it('renders an MCP image result with its mimeType', () => {
    const { container } = renderOutput({
      output: {
        content: [{ type: 'image', data: 'UklGRg==', mimeType: 'image/webp' }],
      },
    })
    const raw = screen.queryByText('tools:toolCall.viewRaw')
    if (raw) fireEvent.click(raw)
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'data:image/webp;base64,UklGRg=='
    )
  })

  it('offers no expand control for a short payload', () => {
    renderOutput()
    expect(screen.queryByText('tools:toolCall.showMore')).not.toBeInTheDocument()
  })

  it('expands and collapses a long payload', () => {
    renderOutput({ output: 'x'.repeat(2000) })
    fireEvent.click(screen.getByText('tools:toolCall.viewRaw'))
    fireEvent.click(screen.getByText('tools:toolCall.showMore'))
    expect(screen.getByText('tools:toolCall.showLess')).toBeInTheDocument()
    fireEvent.click(screen.getByText('tools:toolCall.showLess'))
    expect(screen.getByText('tools:toolCall.showMore')).toBeInTheDocument()
  })

  // Native web search / RAG results render as citation cards, which live
  // outside the scroll box, so an expand toggle would be inert.
  it('offers no expand control for citation output', () => {
    renderOutput({
      output: {
        kind: 'web',
        query: 'q',
        results: Array.from({ length: 12 }, (_, i) => ({
          url: `https://example.com/${i}`,
          title: `Result ${i}`,
          text: 'x'.repeat(120),
        })),
      },
    })
    expect(screen.queryByText('tools:toolCall.showMore')).not.toBeInTheDocument()
  })

  it('leads with a summary and hides the raw payload', () => {
    renderOutput({
      output: { content: [{ type: 'text', text: 'first line\nrest' }] },
    })
    expect(screen.getByText('tools:toolCall.summaryText')).toBeInTheDocument()
    expect(screen.queryByTestId('code-block')).not.toBeInTheDocument()
  })

  it('reveals the raw payload on demand', () => {
    renderOutput({
      output: { content: [{ type: 'text', text: 'first line' }] },
    })
    fireEvent.click(screen.getByText('tools:toolCall.viewRaw'))
    expect(screen.getByTestId('code-block')).toBeInTheDocument()
    fireEvent.click(screen.getByText('tools:toolCall.hideRaw'))
    expect(screen.queryByTestId('code-block')).not.toBeInTheDocument()
  })

  // Expanding is meaningless while the payload is summarised away.
  it('offers expansion only once the raw payload is shown', () => {
    renderOutput({ output: 'x'.repeat(2000) })
    expect(screen.queryByText('tools:toolCall.showMore')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('tools:toolCall.viewRaw'))
    expect(screen.getByText('tools:toolCall.showMore')).toBeInTheDocument()
  })

  it('copies the error text when the call failed', () => {
    renderOutput({ output: undefined, errorText: 'boom' })
    expect(screen.getByTestId('copy')).toHaveAttribute('data-text', 'boom')
  })

  it('renders nothing without output or error', () => {
    const { container } = render(
      <Tool state="input-available" toolCallId="tc1" messageId="m1" defaultOpen>
        <ToolContent>
          <ToolOutput
            output={undefined}
            errorText={undefined}
            resolver={resolver}
          />
        </ToolContent>
      </Tool>
    )
    expect(container).not.toHaveTextContent('tools:toolCall.result')
  })
})
describe('ToolApprovalActions: the Always scope and the disclosures', () => {
  const choice = {
    question: 'permissions:scopeForm.question',
    defaultId: 'prefix:git commit',
    options: [
      { id: 'prefix:git', label: 'prefix git' },
      { id: 'prefix:git commit', label: 'prefix git commit' },
      { id: 'everywhere', label: 'everywhere' },
    ],
  }
  const scopeForm = {
    root: '/work',
    options: [
      { type: 'command_prefix', prefix: 'git' },
      { type: 'command_prefix', prefix: 'git commit' },
    ],
  }
  const pendingWithForm = (chosenId = 'prefix:git commit') => ({
    tc1: {
      requestId: 'r1',
      toolCallId: 'tc1',
      toolName: 'bash',
      threadId: 't1',
      input: { command: 'git commit -m x' },
      choice,
      chosenId,
      scopeForm,
    },
  })

  beforeEach(() => chooseOption.mockClear())

  it('keeps the scope radios inside the Always row, not above the buttons', () => {
    renderApproval(pendingWithForm())
    // Hidden with the Always row until "More options" is opened.
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('approval-more-options'))
    const menu = screen.getByTestId('approval-scope-menu')
    expect(menu).toContainElement(screen.getByRole('radiogroup'))
    expect(screen.getAllByRole('radio')).toHaveLength(3)
  })

  it('names the chosen scope on the Always row and drops the Broader chip', () => {
    renderApproval(pendingWithForm())
    fireEvent.click(screen.getByTestId('approval-more-options'))
    const always = screen
      .getByTestId('approval-scope-menu')
      .querySelector('[data-scope="allow-always"]')!
    expect(always).toHaveTextContent(
      'permissions:scopeForm.alwaysPrefix:git commit'
    )
    expect(always).toHaveTextContent(
      'permissions:scopeForm.alwaysPrefixExplanation'
    )
    expect(always).not.toHaveTextContent('permissions:scope.broader')
  })

  it('shows the Broader chip again when the whole tool is chosen', () => {
    renderApproval(pendingWithForm('everywhere'))
    fireEvent.click(screen.getByTestId('approval-more-options'))
    const always = screen
      .getByTestId('approval-scope-menu')
      .querySelector('[data-scope="allow-always"]')!
    expect(always).toHaveTextContent('permissions:scope.broader')
    expect(always).not.toHaveTextContent('permissions:scopeForm.alwaysPrefix')
  })

  it('passes a picked scope to the store', () => {
    renderApproval(pendingWithForm())
    fireEvent.click(screen.getByTestId('approval-more-options'))
    fireEvent.click(screen.getAllByRole('radio')[0])
    expect(chooseOption).toHaveBeenCalledWith('tc1', 'r1', 'prefix:git')
  })

  it('opens one of the reason and edit panels at a time', () => {
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'npm test' },
      },
    })
    fireEvent.click(screen.getByTestId('approval-edit-toggle'))
    expect(screen.getByTestId('approval-edit')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('approval-deny-reason-toggle'))
    expect(screen.queryByTestId('approval-edit')).not.toBeInTheDocument()
    expect(screen.getByTestId('approval-deny-reason')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('approval-edit-toggle'))
    expect(screen.queryByTestId('approval-deny-reason')).not.toBeInTheDocument()
  })

  it('never shows two Deny buttons: the reason panel turns Deny into Deny and send', () => {
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'npm test' },
      },
    })
    expect(
      screen.getAllByRole('button', { name: 'permissions:scope.deny' })
    ).toHaveLength(1)
    fireEvent.click(screen.getByTestId('approval-deny-reason-toggle'))
    expect(
      screen.queryByRole('button', { name: 'permissions:scope.deny' })
    ).not.toBeInTheDocument()
    const send = screen.getByRole('button', {
      name: 'tools:toolApproval.denyAndSend',
    })
    expect(send).toBeDisabled()
    fireEvent.change(
      screen.getByPlaceholderText('tools:toolApproval.denyReasonPlaceholder'),
      { target: { value: 'not now' } }
    )
    expect(send).toBeEnabled()
    fireEvent.click(send)
    expect(resolveApproval).toHaveBeenCalledWith('tc1', 'deny', 'r1', 'not now')
  })

  it('says why the broader options are off once the command is edited', () => {
    renderApproval({
      tc1: {
        requestId: 'r1',
        toolCallId: 'tc1',
        toolName: 'bash',
        threadId: 't1',
        input: { command: 'npm test' },
      },
    })
    fireEvent.click(screen.getByTestId('approval-more-options'))
    expect(screen.queryByTestId('approval-edited-note')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('approval-edit-toggle'))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'npm run lint' },
    })
    expect(screen.getByTestId('approval-edited-note')).toHaveTextContent(
      'permissions:scope.editedRunsOnce'
    )
    const broader = screen
      .getByTestId('approval-scope-menu')
      .querySelector('[data-scope="allow-thread"]')!
    expect(broader).toBeDisabled()
    expect(broader.getAttribute('aria-describedby')).toContain(
      screen.getByTestId('approval-edited-note').id
    )
  })

  it('does not take focus from a field the person is typing in', () => {
    const composer = document.createElement('textarea')
    document.body.appendChild(composer)
    composer.focus()
    renderApproval({
      tc1: { requestId: 'r1', toolCallId: 'tc1', toolName: 'bash', threadId: 't1' },
    })
    expect(document.activeElement).toBe(composer)
    composer.remove()
  })
})
