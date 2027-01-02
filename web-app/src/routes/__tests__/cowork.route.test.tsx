/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { useTeamConflictRequests } from '@/hooks/useTeamConflictRequests'

/**
 * The Cowork route, driven end to end.
 *
 * Everything below the route is real: the access decision, the origin ledger,
 * the tool dispatcher, the team orchestrator, the destination planner, the
 * checkpoint chain, the compatibility resolver and every container the route
 * renders. What is replaced is the boundary — Tauri commands, the model, the
 * file picker — because those are the parts a Linux container has no way to
 * provide.
 *
 * This exists because the wiring is where the defects were. Each of the three
 * inert features this branch fixed had correct pure functions on both sides and
 * a route that passed the wrong value between them, and no unit test could have
 * seen any of them. So the assertions here are deliberately about *what crossed
 * the boundary*: which root a tool call carried, which grant, which owner id.
 *
 * What is still native-only, and cannot be asserted here: the Tauri WebView
 * itself (layout, focus order, where a control sits), the real OS sandbox
 * backends, and the real `git` invocations behind the worktree commands. Those
 * are covered by `scripts/cowork-compat-smoke.sh` and the platform workflows.
 */

// ---------------------------------------------------------------------------
// The boundary

const h = vi.hoisted(() => ({
  /** Tauri commands, by name. Tests install answers per case. */
  invoke: vi.fn(),
  getSandboxToolchains: vi.fn(
    async (): Promise<{ runnable: string[]; unavailable: string[] } | null> =>
      null
  ),
  directEditCapability: vi.fn(async () => true),
  managedWorktreeCapability: vi.fn(async () => true),
  directEditAuthorize: vi.fn(async () => 'grant-1'),
  directEditRevoke: vi.fn(async () => true),
  directEditRevokeSession: vi.fn(async () => true),
  projectListDir: vi.fn(async () => []),
  projectReadFile: vi.fn(async () => ''),
  awaitsSkills: false,
  attached: vi.fn((_given: { docs: { name: string }[] }) => {}),
  bashJobsList: vi.fn(async (): Promise<unknown[]> => []),
  bashJobKill: vi.fn(async () => ({ outcome: 'killed' })),
  executeAgentTool: vi.fn(async () => ({ content: 'ok' })),
  loadGitStatus: vi.fn(async () => ({
    branch: 'main',
    repoRoot: '/repo',
    files: [],
    additions: 0,
    deletions: 0,
  })),
  pickFolder: vi.fn(async () => '/repo'),
  dataFolder: vi.fn(async () => '/data'),
  discoverCompatibility: vi.fn(async () => ({
    instructions: [],
    skills: [],
    agents: [],
    mcp: [],
    inert: [],
  })),
  /** Every transport the route built, newest last. */
  transports: [] as any[],
  /** The last run's dispatcher, captured from `runTurn`. */
  deps: null as any,
  runTurn: vi.fn(),
  listSubagents: vi.fn(async () => []),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), message: vi.fn() }),
  /** What the composer sends. Tests change it to drive the classifier. */
  text: 'do the thing',
  /** What the server of a custom provider says it runs a model in. */
  serverWindow: vi.fn(async (): Promise<number | null> => null),
  updateModelSettings: vi.fn(async () => {}),
  /** Replaces compactHistory when set (characterization of runRequest). */
  compactHistory: null as null | ((...args: any[]) => any),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/cowork' }),
  useSearch: () => ({}),
  useNavigate: () => vi.fn(),
  Link: (props: any) => <a {...props} />,
}))

vi.mock('@/i18n/react-i18next-compat', () => {
  const t = (k: string, opts?: Record<string, unknown>) =>
    opts && typeof opts === 'object'
      ? `${k}#${Object.values(opts).join(',')}`
      : k
  const hook = { t }
  return { useTranslation: () => hook, i18n: { t } }
})

vi.mock('sonner', () => ({ toast: h.toast }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))

vi.mock('@janhq/tauri-plugin-agent-tools-api', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  directEditCapability: h.directEditCapability,
  managedWorktreeCapability: h.managedWorktreeCapability,
  directEditAuthorize: h.directEditAuthorize,
  directEditRevoke: h.directEditRevoke,
  directEditRevokeSession: h.directEditRevokeSession,
  projectListDir: h.projectListDir,
  projectReadFile: h.projectReadFile,
  bashJobsList: h.bashJobsList,
  bashJobKill: h.bashJobKill,
}))

vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['local/qwen']),
}))

vi.mock('@/lib/agentTools', () => ({
  peekAgentToolSchemas: () => null,
  executeAgentTool: h.executeAgentTool,
  getSandboxToolchains: h.getSandboxToolchains,
  sandboxEnforces: () => true,
  getSandboxStatus: vi.fn(async () => ({
    backend: 'bubblewrap',
    enforces: true,
  })),
}))

vi.mock('@/lib/coworkGit', () => ({
  loadGitStatus: h.loadGitStatus,
  loadGitFileDiff: vi.fn(async () => null),
  repoName: (p: unknown) =>
    String(p ?? '')
      .split('/')
      .pop() ?? '',
  statusBadge: () => 'M',
}))

vi.mock('@/lib/claudeCompatDiscovery', () => ({
  discoverCompatibility: h.discoverCompatibility,
}))

vi.mock('@/hooks/useSkills', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useSkills: () => ({ skills: [], enabled: [], loading: false, awaitsList: h.awaitsSkills }),
}))

vi.mock('@/lib/coworkSubagentRegistry', () => ({
  listSubagents: h.listSubagents,
}))

vi.mock('@/lib/serverWindow', async (orig) => ({
  ...(await orig<typeof import('@/lib/serverWindow')>()),
  fetchServerWindow: h.serverWindow,
}))

vi.mock('@/hooks/useServiceHub', () => {
  const hub = {
    app: () => ({ getJanDataFolder: h.dataFolder }),
    dialog: () => ({ open: h.pickFolder }),
    events: () => ({ listen: vi.fn(async () => () => {}) }),
    models: () => ({ updateModelSettings: h.updateModelSettings }),
  }
  return { useServiceHub: () => hub, getServiceHub: () => hub }
})

vi.mock('@/hooks/useModelProvider', () => {
  const selectedModel = {
    id: 'local/qwen',
    capabilities: ['tools'],
    settings: { ctx_len: { controller_props: { value: 8192 } } },
  }
  const state = {
    selectedModel,
    selectedProvider: 'llamacpp',
    // A run resolves its model from the providers (janhq/jan#8905), not
    // from the bare selection.
    providers: [
      { provider: 'llamacpp', active: true, models: [selectedModel] },
      // A llama-server of the user's own: nothing says its window but itself.
      {
        provider: 'mine',
        active: true,
        base_url: 'http://127.0.0.1:8080/v1',
        models: [{ id: 'qwen3-4b', capabilities: ['tools'] }],
      },
    ],
    selectModelProvider: () => {},
    updateProvider: () => {},
    getProviderByName: (name: string) =>
      state.providers.find((p: { provider: string }) => p.provider === name),
  }
  const useModelProvider: any = () => state
  useModelProvider.getState = () => state
  return { useModelProvider }
})

/** The model, replaced. Everything between the composer and the gate is real. */
vi.mock('@/lib/coworkTransport', () => ({
  CoworkChatTransport: class {
    model = 'model-instance'
    advertisedTools: Record<string, unknown> = {
      read: {},
      grep: {},
      write: {},
      bash: {},
      task: {},
      team: {},
      ask: {},
      todo: {},
    }
    get builtinTools() {
      return this.advertisedTools
    }
    get childToolSet() {
      return this.advertisedTools
    }
    mcpServerFor() {
      return undefined
    }
    answering() {
      return undefined
    }
    constructor(
      public sessionId: string,
      public config: any
    ) {
      h.transports.push(this)
    }
    setConfig(config: any) {
      this.config = config
    }
    unfreezeTools() {}
    persona() {
      return {}
    }
    reasoningProviderOptions() {
      return undefined
    }
    memoryBinding: { projectRoot?: string; temporary?: boolean } | undefined
    setMemoryBinding(binding: { projectRoot?: string; temporary?: boolean }) {
      this.memoryBinding = binding
    }
    neededGroups: string[] = []
    fitTools = vi.fn()
    async refreshTools() {}
    measureContext() {
      return {
        categories: {
          instructions: { known: 'estimated', tokens: 120, method: 'test' },
          skills: { known: true, tokens: 0 },
          repositoryMap: { known: true, tokens: 0 },
          conversation: { known: 'estimated', tokens: 40, method: 'test' },
          tools: { known: 'estimated', tokens: 300, method: 'test' },
        },
        budget: { known: 'estimated', tokens: 8192, method: 'test' },
      }
    }
    async sendMessages() {
      return new ReadableStream({
        start(c) {
          c.close()
        },
      })
    }
  },
}))

// AH-111: a team that ends with failures waits for a person to restart or
// replace a member. Nobody is at the Tasks panel in these tests, so the wait
// is made immediate; its own behaviour is tested in coworkTeamRunControl.
vi.mock('@/lib/coworkTeamControl', async (orig) => ({
  ...(await orig<typeof import('@/lib/coworkTeamControl')>()),
  DECISION_WINDOW_MS: 0,
  COWORK_DECISION_WINDOW_MS: 0,
}))
vi.mock('@/lib/coworkRunner', async (orig) => {
  const actual = await orig<typeof import('@/lib/coworkRunner')>()
  return {
    ...actual,
    runTurn: async (opts: any) => {
      // Captured, not called: each test drives the dispatcher itself, which is
      // exactly the seam a model would exercise.
      h.deps = opts.deps
      return {
        messages: opts.messages,
        steps: 1,
        usage: null,
        sessionTokens: 0,
        ...(await h.runTurn(opts)),
      }
    },
  }
})

// Compaction passes through unless a characterization test installs an answer.
vi.mock('@/lib/compaction', async (orig) => {
  const actual = await orig<typeof import('@/lib/compaction')>()
  return {
    ...actual,
    compactHistory: (...args: Parameters<typeof actual.compactHistory>) =>
      h.compactHistory
        ? h.compactHistory(...args)
        : actual.compactHistory(...args),
  }
})

vi.mock('@/lib/coworkAttachments', async (orig) => ({
  ...(await orig<typeof import('@/lib/coworkAttachments')>()),
  prepareCoworkAttachments: async (given: { docs: { name: string }[] }) => {
    h.attached(given)
    return { modelSuffix: '', shownNote: '', keptImages: [], parts: [], failed: [], truncated: [] }
  },
}))

// Heavy chrome, replaced by the smallest thing that keeps the seam.
vi.mock('@/containers/ChatInput', () => ({
  default: (props: any) => (
    <div data-testid="composer">
      <div data-testid="mock-surface-controls">{props.surfaceControls}</div>
      <div data-testid="mock-below-left">{props.belowLeft}</div>
      {props.belowLeftWithEffort?.({
        effort: null,
        effortOverridden: false,
        effortLabel: null,
      })}
      {props.modelControl}
      <button data-testid="submit" onClick={() => props.onSubmit(h.text)}>
        send
      </button>
      <button data-testid="stop" onClick={() => props.onStop?.()}>
        stop
      </button>
      <button
        data-testid="slash-new"
        onClick={() =>
          props.slashBuiltins?.find((b: any) => b.name === 'new')?.run()
        }
      >
        new
      </button>
    </div>
  ),
}))
// Renders its children: the session-details control lives in the header, and
// a mock that swallowed them would hide the surface these tests assert on.
vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <header>{children}</header>
  ),
}))
vi.mock('@/containers/DropdownModelProvider', () => ({
  default: () => <div data-testid="model-selector" />,
}))
vi.mock('@/containers/SkillSelector', () => ({ default: () => <div /> }))
vi.mock('@/containers/MessageItem', () => ({ MessageItem: () => <div /> }))
vi.mock('@/containers/message/CodeOpenProvider', () => ({
  CodeOpenProvider: ({ children }: any) => <>{children}</>,
  useCodeOpen: () => ({ openCode: vi.fn() }),
}))
vi.mock('@/components/ai-elements/conversation', () => ({
  // The log role and inner node are what the route scrolls, as with the
  // real StickToBottom.
  Conversation: ({ children }: any) => (
    <div role="log">
      <div data-testid="scroller">{children}</div>
    </div>
  ),
  ConversationContent: ({ children }: any) => <div>{children}</div>,
  ConversationScrollButton: () => null,
}))
vi.mock('@/components/PromptProgress', () => ({
  PromptProgress: ({ status }: { status?: { key: string } | null }) => (
    <output data-testid="run-status">{status?.key}</output>
  ),
}))
vi.mock('@/containers/CoworkCodePanel', () => ({
  CoworkCodePanel: (props: any) => (
    <div data-testid="code-panel" data-folder={props.folder ?? ''} />
  ),
}))
vi.mock('@/containers/CoworkPreviewPanel', () => ({
  CoworkPreviewPanel: () => <div />,
}))
vi.mock('@/containers/CoworkTasksPanel', () => ({
  CoworkTasksPanel: (props: any) => (
    <div data-testid="tasks-panel">
      {props.workflows?.flatMap((w: any) =>
        w.tasks.map((task: any) => (
          <div
            key={task.id}
            data-testid={`task-${task.agentName}-${task.callId}`}
            data-status={task.status}
            data-detail={task.detail ?? ''}
            data-parent={task.parentTaskId ?? ''}
          />
        ))
      )}
    </div>
  ),
}))

import { useCoworkSessions } from '@/hooks/useCoworkSessions'
import { useDirectEditGrants } from '@/hooks/useDirectEditGrants'
import { useCoworkWorktrees } from '@/hooks/useCoworkWorktrees'
import { useCoworkCheckpoints } from '@/hooks/useCoworkCheckpoints'
import { useCoworkOrigins } from '@/hooks/useCoworkOrigins'
import { useCoworkActivity } from '@/hooks/useCoworkActivity'
import { useClaudeCompat } from '@/hooks/useClaudeCompat'
import { useCoworkRun } from '@/hooks/useCoworkRun'
import { useModelProvider } from '@/hooks/useModelProvider'
import { isAppNote } from '@/lib/appNotes'
import { CoworkPaneContext, PaneChromeContext } from '@/hooks/useCoworkPane'
import { useCoworkView } from '@/hooks/useCoworkView'
import { useSplitConversation } from '@/hooks/useSplitConversation'
import { useMessageQueue } from '@/stores/message-queue-store'
import { HiddenHostContext } from '@/lib/coworkHosting'
import { useChatAttachments } from '@/hooks/useChatAttachments'
import { useInterfaceSettings } from '@/hooks/useInterfaceSettings'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { forgetAllServerLimits, rememberServerLimit } from '@/lib/contextLimitRecovery'
import { UnfittableRequestError } from '@/lib/cowork/run/unfittable'
import { Route, CoworkPage as PanePage } from '@/routes/cowork'

const CoworkPage = (Route as any).component as () => React.ReactElement

const SESSION = 'session-under-test'
const FOLDER = '/repo'
const WORKTREE = '/data/worktrees/abcd/session-1234'

const worktreeRecord = (path = WORKTREE) => ({
  path,
  branch: 'jan/cowork/session-1234',
  baseSha: 'a'.repeat(40),
  sourceRoot: FOLDER,
  identity: { root: FOLDER, firstCommit: 'b'.repeat(40) },
  uncommittedAtCreation: [] as string[],
})

/** Tauri commands, answered by name. */
function installInvoke(over: Record<string, (args: any) => unknown> = {}) {
  h.invoke.mockImplementation(async (cmd: string, args: any) => {
    const answer = over[cmd]
    if (answer) return answer(args)
    switch (cmd) {
      case 'agent_worktree_ensure':
        return worktreeRecord()
      case 'agent_worktree_state':
        return 'ready'
      case 'agent_worktree_list':
        return []
      case 'agent_worktree_pending':
        return []
      case 'agent_worktree_discard':
        return undefined
      case 'agent_checkpoint_capture':
        return {
          sha: 'c'.repeat(40),
          label: 'do the thing',
          destination: args?.destination ?? 'managed',
          root: args?.root ?? FOLDER,
        }
      case 'agent_checkpoint_plan':
        return { kind: 'restore', sha: 'c'.repeat(40) }
      case 'agent_checkpoint_restore':
        return undefined
      default:
        return undefined
    }
  })
}

function seedSession(over: Record<string, unknown> = {}) {
  useCoworkSessions.setState({
    sessions: [
      {
        id: SESSION,
        title: 'Session',
        folder: FOLDER,
        turns: [],
        messages: [],
        subagents: [],
        created: 1,
        updated: 1,
        mode: 'auto',
        ...over,
      } as any,
    ],
    currentId: SESSION,
  })
}

const renderRoute = async () => {
  const view = render(<CoworkPage />)
  // The capability query and the folder scans are all promises kicked off on
  // mount; settling them here keeps every test past the loading state.
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
  installInvoke()
  // Most tests drive the output panel from the composer's buttons, which are
  // a setting; the default (off) has its own test.
  useInterfaceSettings.setState({ showComposerRailButtons: true })
  h.deps = null
  useTeamConflictRequests.setState({ bySession: {} })
  h.directEditCapability.mockResolvedValue(true)
  h.managedWorktreeCapability.mockResolvedValue(true)
  h.directEditAuthorize.mockResolvedValue('grant-1')
  h.pickFolder.mockResolvedValue('/repo')
  h.dataFolder.mockResolvedValue('/data')
  h.listSubagents.mockResolvedValue([])
  h.discoverCompatibility.mockResolvedValue({
    instructions: [],
    skills: [],
    agents: [],
    mcp: [],
    inert: [],
  })
  h.executeAgentTool.mockResolvedValue({ content: 'ok' })
  h.text = 'do the thing'
  h.serverWindow.mockResolvedValue(null)
  h.compactHistory = null
  useDirectEditGrants.setState({
    capability: { known: false, reason: 'loading' },
    bySession: {},
    generation: 0,
  })
  useCoworkWorktrees.setState({ bySession: {}, errorBySession: {} })
  useCoworkCheckpoints.setState({ bySession: {} })
  useCoworkOrigins.setState({ bySession: {} } as any)
  useCoworkActivity.setState({ tasks: {}, workflows: {} } as any)
  useClaudeCompat.setState({ folders: {}, skillRoots: [] } as any)
  seedSession()
})

afterEach(() => {
  useCoworkSessions.setState({ sessions: [], currentId: null })
})

/**
 * The window width the route sees, through the same `matchMedia` its media
 * queries read. Only `max-width` queries are answered, which is all it asks.
 */
function setViewport(width: number) {
  ;(window.matchMedia as any).mockImplementation((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query)?.[1]
    return {
      matches: max !== undefined && width <= Number(max),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }
  })
}

/** The `hidden` utility itself, not a class that merely contains the word. */
const isHidden = (el: HTMLElement) => el.classList.contains('hidden')

describe('the layout at each width', () => {
  afterEach(() => setViewport(4000))

  it('docks the output panel on a wide window, keeping the composer rail buttons', async () => {
    setViewport(1440)
    await renderRoute()
    // Closed: the rail buttons are in the composer row.
    expect(screen.getAllByRole('button', { name: 'common:rail.code' })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'common:rail.code' }))

    const inspector = await screen.findByTestId('cowork-inspector')
    expect(inspector).toHaveAttribute('data-layout', 'docked')
    // Open: the panel header has them as tabs, and the composer keeps its own,
    // so opening the panel takes nothing away. Both show the open one.
    const code = screen.getAllByRole('button', { name: 'common:rail.code' })
    expect(code).toHaveLength(2)
    const tab = code.find((b) => inspector.contains(b))!
    const inComposer = code.find((b) => screen.getByTestId('composer').contains(b))
    expect(tab).toBeDefined()
    expect(inComposer).toBeDefined()
    for (const b of code) expect(b).toHaveAttribute('aria-pressed', 'true')

    // Pressing the open tab again closes it, as the toolbar always did.
    await userEvent.click(tab)
    await waitFor(() =>
      expect(screen.queryByTestId('cowork-inspector')).toBeNull()
    )
  })

  it('keeps the rail buttons out of the composer by default, with one Output button instead', async () => {
    useInterfaceSettings.setState({ showComposerRailButtons: false })
    setViewport(1440)
    await renderRoute()
    expect(screen.queryByRole('button', { name: 'common:rail.code' })).toBeNull()

    const toggle = screen.getByTestId('cowork-output-toggle')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(toggle)
    const inspector = await screen.findByTestId('cowork-inspector')
    // The panel's own tabs are still there; the composer has none.
    expect(within(inspector).getByRole('button', { name: 'common:rail.changes' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(
      within(screen.getByTestId('composer')).queryByRole('button', { name: 'common:rail.code' })
    ).toBeNull()
    expect(toggle).toHaveAttribute('aria-pressed', 'true')

    // Another tab, closed, and opened again: it comes back on that tab.
    await userEvent.click(within(inspector).getByRole('button', { name: 'common:rail.code' }))
    await userEvent.click(toggle)
    await waitFor(() => expect(screen.queryByTestId('cowork-inspector')).toBeNull())
    await userEvent.click(toggle)
    expect(
      within(await screen.findByTestId('cowork-inspector')).getByRole('button', {
        name: 'common:rail.code',
      })
    ).toHaveAttribute('aria-pressed', 'true')
    // The open panel is remembered; leave it closed for the next test.
    await userEvent.click(toggle)
    await waitFor(() => expect(screen.queryByTestId('cowork-inspector')).toBeNull())
  })

  it('puts the panel in a drawer below 1100px that its scrim closes', async () => {
    setViewport(900)
    await renderRoute()
    await userEvent.click(screen.getByRole('button', { name: 'common:rail.code' }))
    const inspector = await screen.findByTestId('cowork-inspector')
    expect(inspector).toHaveAttribute('data-layout', 'drawer')

    await userEvent.click(
      screen.getByRole('button', { name: 'common:rail.closeOverlay' })
    )
    await waitFor(() =>
      expect(screen.queryByTestId('cowork-inspector')).toBeNull()
    )
    expect(
      screen.getByRole('button', { name: 'common:rail.code' })
    ).toHaveAttribute('aria-pressed', 'false')
  })

  it('puts a phone’s other views in the header menu, and goes back from them', async () => {
    setViewport(390)
    await renderRoute()
    // No row of tabs over the page: the conversation has it to itself.
    const menu = await screen.findByTestId('cowork-phone-menu')
    expect(screen.queryByTestId('cowork-view-switch')).toBeNull()
    await userEvent.click(menu)
    // Straight to the changes, where an empty panel would say nothing.
    await userEvent.click(await screen.findByTestId('cowork-view-output'))
    const inspector = await screen.findByTestId('cowork-inspector')
    expect(inspector).toHaveAttribute('data-layout', 'full')
    expect(isHidden(screen.getByTestId('cowork-content-view'))).toBe(true)
    // Hidden, not unmounted: the draft lives in the composer.
    expect(screen.getByTestId('composer')).toBeInTheDocument()
    // The page header goes back from here, so the panel has no button for it.
    expect(within(inspector).queryByRole('button', { name: 'common:coworkLayout.back' })).toBeNull()

    await userEvent.click(screen.getByTestId('cowork-phone-menu'))
    await userEvent.click(await screen.findByTestId('cowork-view-details'))
    expect(await screen.findByTestId('session-details-body')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('cowork-phone-menu'))
    await userEvent.click(await screen.findByTestId('cowork-view-content'))
    await waitFor(() => expect(isHidden(screen.getByTestId('cowork-content-view'))).toBe(false))
  })

  it('shows one view at a time on a small tablet, keeping the composer mounted', async () => {
    setViewport(700)
    await renderRoute()
    const switcher = await screen.findByRole('group', {
      name: 'common:coworkLayout.views',
    })
    expect(switcher).toBeInTheDocument()
    expect(screen.getByTestId('cowork-view-content')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    // The details control is a view here, not a dialog in the bar.
    expect(screen.queryByTestId('session-details-trigger')).toBeNull()

    await userEvent.click(screen.getByTestId('cowork-view-output'))
    const inspector = await screen.findByTestId('cowork-inspector')
    expect(inspector).toHaveAttribute('data-layout', 'full')
    expect(isHidden(screen.getByTestId('cowork-content-view'))).toBe(true)
    // Hidden, not unmounted: the draft lives in the composer.
    expect(screen.getByTestId('composer')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'common:rail.code' })).toHaveLength(1)

    // Choosing a tab keeps the output view and marks the tab.
    await userEvent.click(screen.getByRole('button', { name: 'common:rail.code' }))
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'common:rail.code' })
      ).toHaveAttribute('aria-pressed', 'true')
    )
    expect(screen.getByTestId('cowork-view-output')).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    await userEvent.click(
      screen.getByRole('button', { name: 'common:coworkLayout.back' })
    )
    await waitFor(() =>
      expect(isHidden(screen.getByTestId('cowork-content-view'))).toBe(false)
    )
    expect(screen.queryByTestId('cowork-inspector')).toBeNull()

    await userEvent.click(screen.getByTestId('cowork-view-details'))
    const details = await screen.findByTestId('cowork-details-view')
    expect(details).toBeInTheDocument()
    // A page's scrollbar sits on the pane edge: it pulls out over the shell's
    // 12px gutter (-mr-3) and the gutter moves inside as padding.
    expect(details).toHaveClass('-mr-3', 'pr-4')
    expect(screen.getByTestId('session-details-body')).toBeInTheDocument()
    expect(screen.getAllByTestId('model-selector')).toHaveLength(1)
  })
})

/**
 * A session that has already had a turn.
 *
 * The opening turn of a bound session is deliberately review-only — the
 * classifier answers an ambiguous first request with a proposal — so a test
 * about what a *working* run may write has to be past that, exactly as a real
 * session is.
 */
const PRIOR_TURNS = [
  { role: 'user', content: 'earlier question' },
  { role: 'assistant', content: 'earlier answer' },
] as any[]

/** Send a turn and hand back the dispatcher the route built for it. */
async function runOneTurn() {
  await userEvent.click(screen.getByTestId('submit'))
  await waitFor(() => expect(h.deps).not.toBeNull())
  return h.deps
}

const call = (name: string, input: unknown, id = 'c1') => ({
  toolCallId: id,
  toolName: name,
  input,
})

describe('streamed assistant turns', () => {
  it('keeps each model reply in its own row across consecutive steps', async () => {
    let observed: string[] = []
    h.runTurn.mockImplementation(async ({ deps }: any) => {
      for (const [step, text] of ['First reply.', 'Second reply.'].entries()) {
        deps.sink.onText(text)
        deps.onStep({
          step: step + 1,
          result: { text, toolCalls: [], usage: null, aborted: false },
          turns: [{ role: 'assistant', content: text }],
          outcomes: new Map(),
        })
      }
      observed = (useCoworkRun.getState().liveTurns[SESSION] ?? [])
        .filter((turn) => turn.role === 'assistant')
        .map((turn) => turn.content)
    })
    await renderRoute()
    await runOneTurn()

    expect(h.runTurn).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(observed).toEqual(['First reply.', 'Second reply.']))
  })
})

/** Open the access menu and choose one mode. */
async function chooseAccess(mode: string) {
  await userEvent.click(
    screen.getByRole('button', { name: 'common:coworkAccess.label' })
  )
  await userEvent.click(
    await screen.findByText(`common:coworkAccess.${mode}.label`)
  )
}

describe('what a run carries, decided by the route', () => {
  it('grants an attached folder before direct edits and respects Review only afterward', async () => {
    seedSession({ access: 'edit-folder' })
    await renderRoute()
    await waitFor(() =>
      expect(h.directEditAuthorize).toHaveBeenCalledWith('/data', SESSION, FOLDER)
    )
    await waitFor(() =>
      expect(useDirectEditGrants.getState().bySession[SESSION]?.grantId).toBe('grant-1')
    )

    await chooseAccess('review-only')
    await waitFor(() =>
      expect(useCoworkSessions.getState().sessions[0]?.access).toBe('review-only')
    )
    expect(useDirectEditGrants.getState().bySession[SESSION]).toBeUndefined()
  })

  // Mail from another session, or a phone's message, opens the session it is for
  // and is sent at once, while the grant is only being asked for.
  it('waits with a queued message until the folder it may edit is granted', async () => {
    seedSession({ access: 'edit-folder' })
    useMessageQueue.getState().enqueue(SESSION, { id: 'm1', text: 'fix it', createdAt: 1 })
    let deps: any // eslint-disable-line @typescript-eslint/no-explicit-any
    h.runTurn.mockImplementation(async (opts: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      deps = opts.deps
    })
    await renderRoute()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({ readOnlyProject: FOLDER, writeGrant: 'grant-1' })
    )
    h.runTurn.mockReset()
  })

  // Seen live on a busy PC: the first message was typed before the right to edit
  // was there, and the run was told that the folder is read-only.
  it.each([
    ['the platform', h.directEditCapability, true],
    ['the grant', h.directEditAuthorize, 'grant-1'],
  ])('waits for %s with a typed message too, and sends it once', async (_what, asked, answer) => {
    seedSession({ access: 'edit-folder' })
    let grant = () => {}
    asked.mockImplementationOnce((async () => {
      await new Promise<void>((r) => (grant = r))
      return answer
    }) as never)
    let deps: any // eslint-disable-line @typescript-eslint/no-explicit-any
    h.runTurn.mockImplementation(async (opts: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      deps = opts.deps
    })
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await act(() => new Promise((r) => setTimeout(r, 100)))
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(useMessageQueue.getState().getQueue(SESSION)).toMatchObject([{ opening: true, held: false }])
    await act(async () => grant())
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({ readOnlyProject: FOLDER, writeGrant: 'grant-1' })
    )
    expect(useMessageQueue.getState().getQueue(SESSION)).toEqual([])
    h.runTurn.mockReset()
  })

  // The task of a campaign, a phone's message and mail are sent the moment the
  // session's page opens, which is also when the project's files are read.
  it('waits with a queued message until the folder has been read', async () => {
    seedSession()
    h.projectReadFile.mockImplementation((async (_data: string, _folder: string, name: string) => {
      await new Promise((r) => setTimeout(r, 40))
      if (name !== 'FLINT.md') throw new Error('file not found')
      return { content: 'Always answer in rhyme.', binary: false, oversized: false }
    }) as never)
    useMessageQueue.getState().enqueue(SESSION, { id: 'm1', text: 'fix it', createdAt: 1 })
    await renderRoute()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.config.projectInstructions).toBe('Always answer in rhyme.')
    h.projectReadFile.mockReset()
    h.runTurn.mockReset()
  })

  // The composer holds the document of the next message by then.
  it('sends a message that waited with its own document only', async () => {
    seedSession({ access: 'edit-folder' })
    const doc = (name: string) => ({ type: 'document', name, path: `/docs/${name}` }) as never
    const staged = useChatAttachments.getState()
    let grant = () => {}
    h.directEditAuthorize.mockImplementationOnce((async () => {
      await new Promise<void>((r) => (grant = r))
      return 'grant-1'
    }) as never)
    await renderRoute()
    staged.setAttachments(SESSION, [doc('first.txt')])
    await userEvent.click(screen.getByTestId('submit'))
    staged.setAttachments(SESSION, [doc('next.txt')])
    await act(async () => grant())
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.attached.mock.calls.map(([given]) => given.docs.map((d) => d.name))).toEqual([['first.txt']])
    expect(staged.getAttachments(SESSION).map((d) => d.name)).toEqual(['next.txt'])
    staged.clearAttachments(SESSION)
    h.runTurn.mockReset()
  })

  // Seen live after an app start on a busy PC: the worktree of the session took
  // eleven seconds to come back, and its message had gone without it after ten.
  it.each([
    ['is being set up', 'agent_worktree_resume'],
    ['waits for Git to answer', 'agent_is_git_repo'],
  ])('waits for a worktree as long as it %s', async (_what, slow) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      seedSession({ access: 'managed-worktree', turns: PRIOR_TURNS })
      let found = () => {}
      const answers = { agent_is_git_repo: true, agent_worktree_resume: worktreeRecord() }
      const answer = (cmd: keyof typeof answers) => async () => {
        if (cmd === slow) await new Promise<void>((r) => (found = r))
        return answers[cmd]
      }
      installInvoke({
        agent_is_git_repo: answer('agent_is_git_repo'),
        agent_worktree_resume: answer('agent_worktree_resume'),
      })
      await renderRoute()
      await act(async () => void (await vi.advanceTimersByTimeAsync(500)))
      fireEvent.click(screen.getByTestId('submit'))
      await act(async () => void (await vi.advanceTimersByTimeAsync(40_000)))
      expect(h.runTurn).not.toHaveBeenCalled()
      await act(async () => found())
      await act(async () => void (await vi.advanceTimersByTimeAsync(500)))
      expect(h.runTurn).toHaveBeenCalledTimes(1)
      await h.deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
      expect(h.executeAgentTool).toHaveBeenCalledWith(
        'write',
        expect.anything(),
        SESSION,
        expect.objectContaining({ readOnlyProject: WORKTREE })
      )
    } finally {
      vi.useRealTimers()
      h.runTurn.mockReset()
    }
  })

  // Two dropped files with the same name have the same path here: only the name.
  it('sends a message that waited with its own file, not one of the same name', async () => {
    seedSession({ access: 'edit-folder' })
    const doc = (size: number) => ({ type: 'document', name: 'index.ts', path: 'index.ts', size }) as never
    const staged = useChatAttachments.getState()
    let grant = () => {}
    h.directEditAuthorize.mockImplementationOnce((async () => {
      await new Promise<void>((r) => (grant = r))
      return 'grant-1'
    }) as never)
    await renderRoute()
    staged.setAttachments(SESSION, [doc(1)])
    await userEvent.click(screen.getByTestId('submit'))
    staged.setAttachments(SESSION, [doc(2)])
    await act(async () => grant())
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.attached.mock.calls[0][0].docs).toEqual([doc(1)])
    expect(staged.getAttachments(SESSION)).toEqual([doc(2)])
    staged.clearAttachments(SESSION)
    h.runTurn.mockReset()
  })

  // It goes on with a session that was left; what was asked of the window is for the
  // page that is seen.
  it('leaves a request for a folder to the page in view', async () => {
    seedSession()
    useCoworkRun.setState({ attachFolderRequested: true })
    const hidden = render(
      <HiddenHostContext.Provider value={true}>
        <CoworkPage />
      </HiddenHostContext.Provider>
    )
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))))
    expect(h.pickFolder).not.toHaveBeenCalled()
    expect(useCoworkRun.getState().attachFolderRequested).toBe(true)
    useCoworkRun.setState({ pendingPreview: { sessionId: SESSION, path: 'a.html' } as never })
    hidden.unmount()
    expect(useCoworkRun.getState().pendingPreview).toMatchObject({ path: 'a.html' })
    useCoworkRun.setState({ attachFolderRequested: false, pendingPreview: null as never })
  })

  // Both show the same folder, and what had been read for it was thrown away because
  // another session had started the reading.
  it('knows the instructions of a folder in the session that was opened meanwhile', async () => {
    seedSession()
    const [first] = useCoworkSessions.getState().sessions
    useCoworkSessions.setState({ sessions: [first, { ...first, id: 'sess-2' }] })
    let read = () => {}
    const reading = new Promise<void>((r) => (read = r))
    h.projectReadFile.mockImplementation((async (_data: string, _folder: string, name: string) => {
      await reading
      if (name !== 'FLINT.md') throw new Error('file not found')
      return { content: 'Always answer in rhyme.', binary: false, oversized: false }
    }) as never)
    await renderRoute()
    act(() => useCoworkSessions.setState({ currentId: 'sess-2' }))
    await act(async () => read())
    await userEvent.click(screen.getByTestId('submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.config.projectInstructions).toBe('Always answer in rhyme.')
    h.projectReadFile.mockReset()
    h.runTurn.mockReset()
  })

  // The right to edit the folder before was still there, and the message went with it.
  it('waits for the grant of a folder that was picked instead of the last one', async () => {
    seedSession({ access: 'edit-folder' })
    await renderRoute()
    await waitFor(() => expect(useDirectEditGrants.getState().bySession[SESSION]?.grantId).toBe('grant-1'))
    let revoked = () => {}
    h.directEditRevoke.mockImplementationOnce((() => new Promise((r) => (revoked = () => r(true)))) as never)
    h.directEditAuthorize.mockResolvedValue('grant-2')
    act(() => {
      const [session] = useCoworkSessions.getState().sessions
      useCoworkSessions.setState({ sessions: [{ ...session, folder: '/other' }] })
    })
    await userEvent.click(screen.getByTestId('submit'))
    await act(() => new Promise((r) => setTimeout(r, 100)))
    expect(h.runTurn).not.toHaveBeenCalled()
    await act(async () => revoked())
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(useDirectEditGrants.getState().bySession[SESSION]).toMatchObject({ grantId: 'grant-2', folder: '/other' })
    h.runTurn.mockReset()
  })

  // The answer for a session that was left counted as the one for the session in view.
  it('does not wait for ever when the grant of another session comes late', async () => {
    seedSession({ access: 'edit-folder' })
    const [first] = useCoworkSessions.getState().sessions
    useCoworkSessions.setState({ sessions: [first, { ...first, id: 'sess-2' }] })
    let grant = () => {}
    h.directEditAuthorize.mockImplementation((async (_data: string, sid: string) => {
      if (sid !== SESSION) throw new Error('gone')
      await new Promise<void>((r) => (grant = r))
      return 'grant-1'
    }) as never)
    await renderRoute()
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalledTimes(1))
    act(() => useCoworkSessions.setState({ currentId: 'sess-2' }))
    await waitFor(() => expect(h.toast.error).toHaveBeenCalled())
    await act(async () => grant())
    await userEvent.click(screen.getByTestId('submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    h.runTurn.mockReset()
  })

  it('waits with a queued message until the skills it may name are listed', async () => {
    h.awaitsSkills = true
    seedSession()
    useMessageQueue.getState().enqueue(SESSION, { id: 'm1', text: '/deploy it', createdAt: 1 })
    await renderRoute()
    await act(() => new Promise((r) => setTimeout(r, 200)))
    h.awaitsSkills = false
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(useMessageQueue.getState().getQueue(SESSION)).toHaveLength(1)
    useMessageQueue.setState({ queues: {} })
  })

  it.each([
    ['cannot be granted', () => h.directEditAuthorize.mockRejectedValueOnce(new Error('gone'))],
    ['this platform cannot protect', () => h.directEditCapability.mockResolvedValue(false)],
  ])('does not wait for ever for a folder that %s', async (_, given) => {
    seedSession({ access: 'edit-folder' })
    given()
    useMessageQueue.getState().enqueue(SESSION, { id: 'm1', text: 'fix it', createdAt: 1 })
    await renderRoute()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    h.runTurn.mockReset()
  })

  it('writes nowhere in review only, whatever the folder is', async () => {
    await renderRoute()
    const deps = await runOneTurn()

    await deps.dispatch(call('read', { path: 'src/index.ts' }))

    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'read',
      { path: 'src/index.ts' },
      SESSION,
      expect.objectContaining({ readOnlyProject: FOLDER, writeGrant: null })
    )
  })

  it('carries the grant, and the folder, once direct editing is confirmed', async () => {
    seedSession({ turns: PRIOR_TURNS })
    await renderRoute()
    await chooseAccess('edit-folder')
    // Selecting is not confirming: the dialog is the second half.
    expect(h.directEditAuthorize).not.toHaveBeenCalled()

    await userEvent.click(
      await screen.findByText('common:coworkAccess.confirm.confirm')
    )
    await waitFor(() =>
      expect(h.directEditAuthorize).toHaveBeenCalledWith(
        '/data',
        SESSION,
        FOLDER
      )
    )

    const deps = await runOneTurn()
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))

    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({
        readOnlyProject: FOLDER,
        writeGrant: 'grant-1',
      })
    )
  })

  it('reads and writes the worktree, not the checkout, in managed mode', async () => {
    // The defect this branch fixed, asserted where it lived: the mode was
    // chosen, the worktree made, the grant issued — and the run used none of
    // it.
    seedSession({ turns: PRIOR_TURNS })
    await renderRoute()
    await chooseAccess('managed-worktree')

    await waitFor(() =>
      expect(h.directEditAuthorize).toHaveBeenCalledWith(
        '/data',
        SESSION,
        WORKTREE
      )
    )
    expect(h.invoke).toHaveBeenCalledWith(
      'agent_worktree_ensure',
      expect.objectContaining({ project: FOLDER, sessionId: SESSION })
    )

    const deps = await runOneTurn()
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))

    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({
        readOnlyProject: WORKTREE,
        writeGrant: 'grant-1',
      })
    )
    // Memory follows the project, not the tree this run reads: a managed
    // worktree is the same project, so it must recall the attached folder's
    // memory rather than start a project of its own.
    expect(h.transports.at(-1)?.memoryBinding).toEqual({
      projectRoot: FOLDER,
      temporary: false,
    })
  })

  it('tells the model which toolchains the sandbox can run', async () => {
    h.getSandboxToolchains.mockResolvedValueOnce({
      runnable: ['node', 'npm'],
      unavailable: ['python', 'git'],
    })
    await renderRoute()
    await runOneTurn()
    expect(h.transports.at(-1)?.config).toEqual(
      expect.objectContaining({
        runnable: ['node', 'npm'],
        unavailable: ['python', 'git'],
      })
    )
  })

  it('does not start a run against a worktree that is no longer there', async () => {
    await renderRoute()
    await chooseAccess('managed-worktree')
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())

    installInvoke({ agent_worktree_state: () => 'missing' })
    await userEvent.click(screen.getByTestId('submit'))

    // Nothing ran, the authority is gone, and the user is told which of the
    // ways a worktree can go stale happened.
    await waitFor(() => expect(h.toast.error).toHaveBeenCalled())
    expect(h.runTurn).not.toHaveBeenCalled()
    // The grant it was holding is handed back, not merely forgotten here.
    expect(h.directEditRevoke).toHaveBeenCalledWith('grant-1')
  })

  it('keeps a session in review when the platform cannot confine writes', async () => {
    h.directEditCapability.mockResolvedValue(false)
    h.managedWorktreeCapability.mockResolvedValue(false)
    seedSession({ turns: PRIOR_TURNS })
    await renderRoute()

    await userEvent.click(
      screen.getByRole('button', { name: 'common:coworkAccess.label' })
    )
    const option = (
      await screen.findByText('common:coworkAccess.edit-folder.label')
    ).closest('[role="menuitemradio"]')
    expect(option).toHaveAttribute('aria-disabled', 'true')

    // The menu stays open on a choice that cannot be made, so the reason stays
    // on screen; dismiss it before driving the composer.
    await userEvent.keyboard('{Escape}')
    const deps = await runOneTurn()
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({ writeGrant: null })
    )
  })

  it('drops a grant that arrives for a folder nobody is on any more', async () => {
    // The stale reply: the picker moved the session while the backend was
    // still answering. A grant kept here would be authority nobody asked for.
    let release: (id: string) => void = () => {}
    h.directEditAuthorize.mockImplementationOnce(
      () => new Promise<string>((resolve) => (release = resolve))
    )
    await renderRoute()
    await chooseAccess('edit-folder')
    await userEvent.click(
      await screen.findByText('common:coworkAccess.confirm.confirm')
    )

    act(() => {
      useCoworkSessions.getState().setFolder(SESSION, '/somewhere-else')
    })
    await act(async () => {
      release('grant-late')
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(h.directEditRevoke).toHaveBeenCalledWith('grant-late')
    )
    // The folder they are on gets one of its own.
    await waitFor(() =>
      expect(useDirectEditGrants.getState().bySession[SESSION]).toMatchObject({
        folder: '/somewhere-else',
        grantId: 'grant-1',
      })
    )
  })
})

describe('the second gate, which exists to disagree with the first', () => {
  it('carries nothing when the grant on file was issued to another session', async () => {
    seedSession({ turns: PRIOR_TURNS })
    await renderRoute()
    await chooseAccess('edit-folder')
    await userEvent.click(
      await screen.findByText('common:coworkAccess.confirm.confirm')
    )
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())

    // A grant held for a different session is not this session's authority,
    // however the preference reads.
    act(() => {
      useDirectEditGrants.setState((prev) => ({
        bySession: {
          ...prev.bySession,
          [SESSION]: {
            sessionId: 'someone-else',
            folder: FOLDER,
            grantId: 'grant-1',
          },
        },
      }))
    })

    const deps = await runOneTurn()
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))

    // The run went ahead — into its sandbox, carrying nothing.
    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'write',
      expect.anything(),
      SESSION,
      expect.objectContaining({ writeGrant: null })
    )
  })

  it('refuses a change a skill the user asked for never reached', async () => {
    seedSession({ turns: PRIOR_TURNS })
    await renderRoute()
    await chooseAccess('managed-worktree')
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())

    h.text = 'use the missing-skill skill and rename the parser'
    const deps = await runOneTurn()
    const result = await deps.dispatch(
      call('write', { path: 'a.ts', content: 'x' })
    )

    expect(result.isError).toBe(true)
    expect(h.executeAgentTool).not.toHaveBeenCalled()
  })
})

describe('a team, dispatched by the route', () => {
  it('gives an isolated child its own worktree, grant and owner', async () => {
    const made: string[] = []
    installInvoke({
      agent_worktree_ensure: (args: any) => {
        made.push(args.sessionId)
        return worktreeRecord(`/data/worktrees/abcd/${args.sessionId}`)
      },
    })
    h.directEditAuthorize.mockImplementation(
      async (_d: string, owner: string) => `grant-${owner}`
    )
    await renderRoute()
    const deps = await runOneTurn()

    const result = await deps.dispatch(
      call('team', {
        tasks: [
          { id: 'a', description: 'do a', isolate: true },
          { id: 'b', description: 'do b', isolate: true },
        ],
      })
    )

    // Two children, two checkouts, two grants — provisioned before either
    // started.
    const children = made.filter((one) => one.includes('--child-'))
    expect(new Set(children).size).toBe(2)
    expect(result.output).toContain('own checkout')
    // And the authority goes back when the team is over.
    await waitFor(() =>
      expect(h.directEditRevoke).toHaveBeenCalledWith(
        expect.stringContaining('--child-')
      )
    )
  })

  it('refuses the whole team when one checkout cannot be made', async () => {
    h.directEditAuthorize.mockImplementation(
      async (_d: string, owner: string) => `grant-${owner}`
    )
    installInvoke({
      agent_worktree_ensure: (args: any) => {
        if (String(args.sessionId).endsWith('b')) {
          throw new Error('branch jan/cowork/x already exists')
        }
        return worktreeRecord(`/data/worktrees/abcd/${args.sessionId}`)
      },
    })
    await renderRoute()
    const deps = await runOneTurn()

    const result = await deps.dispatch(
      call('team', {
        tasks: [
          { id: 'a', description: 'do a', isolate: true },
          { id: 'b', description: 'do b', isolate: true },
        ],
      })
    )

    expect(result.isError).toBe(true)
    expect(result.output).toContain('already exists')
    // Half a team isolated is worse than none: the one that succeeded does
    // not keep the authority it was given.
    expect(h.directEditRevoke).toHaveBeenCalledWith(
      expect.stringContaining('--child-a')
    )
  })

  it('asks about overlapping tasks before anything is provisioned, and runs nothing when declined', async () => {
    await renderRoute()
    const deps = await runOneTurn()

    const pending = deps.dispatch(
      call('team', {
        tasks: [
          { id: 'a', description: 'do a', writes: ['src/x.ts'], isolate: true },
          { id: 'b', description: 'do b', writes: ['SRC\\x.ts'], isolate: true },
        ],
      })
    )

    // AH-109: the overlap goes to the person, named by both tasks and the
    // path, while nothing has been provisioned or dispatched.
    await waitFor(() =>
      expect(
        Object.values(useTeamConflictRequests.getState().bySession)
      ).toHaveLength(1)
    )
    const request = Object.values(useTeamConflictRequests.getState().bySession)[0]
    expect(request.conflicts[0].tasks).toEqual(['a', 'b'])
    expect(await screen.findByTestId('team-conflicts')).toBeInTheDocument()
    expect(h.invoke).not.toHaveBeenCalledWith(
      'agent_worktree_ensure',
      expect.anything()
    )

    act(() =>
      useTeamConflictRequests
        .getState()
        .answer(request.sessionId, { kind: 'cancel' })
    )
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.output).toContain('chose not to run')
    expect(h.invoke).not.toHaveBeenCalledWith(
      'agent_worktree_ensure',
      expect.anything()
    )
  })

  it('still refuses a graph that could not finish, without asking anyone', async () => {
    await renderRoute()
    const deps = await runOneTurn()
    const result = await deps.dispatch(
      call('team', {
        tasks: [{ id: 'a', description: 'do a', dependsOn: [], depends_on: ['ghost'] }],
      })
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('ghost')
    expect(useTeamConflictRequests.getState().bySession).toEqual({})
  })

  it('shows the team as one unit of work with its children under it', async () => {
    await renderRoute()
    const deps = await runOneTurn()
    await deps.dispatch(
      call('team', {
        tasks: [{ id: 'a', description: 'do a' }],
      })
    )

    const tasks = Object.values(useCoworkActivity.getState().tasks) as any[]
    const team = tasks.find((one) => one.agentName === 'team')
    expect(team).toBeTruthy()
    // The child hangs under the team rather than appearing as an unrelated
    // errand.
    expect(tasks.some((one) => one.parentTaskId === team.id)).toBe(true)
  })
})

/**
 * Readiness, compatibility, skill folders and context accounting live behind
 * the session-details control now -- they are reference material, not part of
 * the conversation -- so a test that asserts on them has to open it first.
 */
async function openSessionDetails() {
  fireEvent.click(await screen.findByTestId('session-details-trigger'))
  return await screen.findByTestId('session-details-body')
}

describe('what the route says about the run', () => {
  it('names the worktree, its branch and what it cannot see', async () => {
    installInvoke({
      agent_worktree_ensure: () => ({
        ...worktreeRecord(),
        uncommittedAtCreation: ['src/edited.ts'],
      }),
    })
    await renderRoute()
    await chooseAccess('managed-worktree')

    await openSessionDetails()
    const card = await screen.findByRole('region', {
      name: 'common:readiness.title',
    })
    await waitFor(() => expect(card).toHaveTextContent(WORKTREE))
    expect(card).toHaveTextContent('jan/cowork/session-1234')
    expect(card).toHaveTextContent('common:readiness.worktree.unseen.value#1')
  })

  it('reports the tree the changes are in, not the folder attached', async () => {
    h.loadGitStatus.mockImplementation(async (root: string) => ({
      branch: 'main',
      repoRoot: root,
      files:
        root === WORKTREE
          ? [
              {
                path: 'a.ts',
                origPath: null,
                status: 'modified',
                staged: false,
                unstaged: true,
                additions: 1,
                deletions: 0,
                binary: false,
              },
            ]
          : [],
      additions: root === WORKTREE ? 1 : 0,
      deletions: 0,
    }))
    await renderRoute()
    await chooseAccess('managed-worktree')
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())

    await waitFor(() =>
      expect(h.loadGitStatus).toHaveBeenCalledWith(WORKTREE, expect.anything())
    )

    const deps = await runOneTurn()
    await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))

    // The origin ledger is written against the worktree, so a real change is
    // attributable rather than filed as external.
    await waitFor(() => {
      const recorded = useCoworkOrigins.getState().bySession[SESSION]
      expect(recorded?.summary.tree).toBe(WORKTREE)
    })
  })

  it('takes a checkpoint before a run that can change something, and none before one that cannot', async () => {
    await renderRoute()
    await runOneTurn()
    // Review only: nothing to undo, so nothing is recorded.
    expect(h.invoke).not.toHaveBeenCalledWith(
      'agent_checkpoint_capture',
      expect.anything()
    )

    await chooseAccess('managed-worktree')
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())
    await runOneTurn()

    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith(
        'agent_checkpoint_capture',
        expect.objectContaining({
          root: WORKTREE,
          destination: 'managed',
          threadId: SESSION,
        })
      )
    )
  })

  it('offers a rewind that restores only where Jan owns the tree', async () => {
    useCoworkCheckpoints.setState({
      bySession: {
        [SESSION]: [
          {
            sha: 'c'.repeat(40),
            label: 'earlier turn',
            destination: 'managed',
            root: WORKTREE,
            at: 1,
            access: 'managed-worktree',
          },
        ],
      },
    })
    await renderRoute()
    await chooseAccess('managed-worktree')
    await waitFor(() => expect(h.directEditAuthorize).toHaveBeenCalled())

    // The composer's copy: the panel may already be open, with its own.
    await userEvent.click(
      within(screen.getByTestId('composer')).getByRole('button', {
        name: 'common:rail.changes',
      })
    )
    await userEvent.click(await screen.findByText('common:rewind.goBack'))
    // Planning changes nothing; the restore waits for the confirmation.
    expect(h.invoke).not.toHaveBeenCalledWith(
      'agent_checkpoint_restore',
      expect.anything()
    )

    await userEvent.click(
      await screen.findByText('common:rewind.confirmRestore')
    )
    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith(
        'agent_checkpoint_restore',
        expect.objectContaining({ latest: 'c'.repeat(40) })
      )
    )
  })

  it('offers the work a crashed run left behind, without restoring access to it', async () => {
    installInvoke({
      agent_worktree_list: () => [
        worktreeRecord('/data/worktrees/abcd/orphan'),
      ],
    })
    await renderRoute()

    const panel = await screen.findByTestId('cowork-worktree-recovery')
    await userEvent.click(screen.getByText('common:worktreeRecovery.review'))
    expect(panel).toHaveTextContent('…/abcd/orphan')

    await userEvent.click(screen.getByText('common:worktreeRecovery.use'))

    // Adopting tells the session where the work is. It does not make it
    // writable: no grant is issued, the session holds none, and the run that
    // follows carries none.
    expect(h.directEditAuthorize).not.toHaveBeenCalled()
    expect(useDirectEditGrants.getState().bySession[SESSION]).toBeUndefined()
    expect(useCoworkWorktrees.getState().bySession[SESSION]?.path).toBe(
      '/data/worktrees/abcd/orphan'
    )

    const deps = await runOneTurn()
    await deps.dispatch(call('read', { path: 'a.ts' }))
    expect(h.executeAgentTool).toHaveBeenCalledWith(
      'read',
      expect.anything(),
      SESSION,
      expect.objectContaining({ writeGrant: null })
    )
  })
})

describe('a repository that brings its own configuration', () => {
  const withAgent = {
    instructions: [],
    skills: [],
    agents: [
      {
        name: 'reviewer',
        path: `${FOLDER}/.claude/agents/reviewer.md`,
        description: 'reviews the parser',
        tools: ['read', 'grep'],
        content: 'You review parsers.',
        canonicalInside: true,
      },
    ],
    mcp: [],
    inert: [],
  }

  it('has its instructions in a run that starts as the page opens', async () => {
    h.discoverCompatibility.mockImplementation((async () => {
      await new Promise((r) => setTimeout(r, 40))
      const file = { name: 'CLAUDE.md', path: `${FOLDER}/CLAUDE.md`, content: 'Use tabs.', canonicalInside: true }
      return { ...withAgent, instructions: [file] }
    }) as never)
    useClaudeCompat.setState({ folders: { [FOLDER]: { enabled: true } }, skillRoots: [] } as never)
    seedSession()
    useMessageQueue.getState().enqueue(SESSION, { id: 'm1', text: 'fix it', createdAt: 1 })
    await renderRoute()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.config.compatInstructions).toEqual([{ name: 'CLAUDE.md', content: 'Use tabs.' }])
    h.runTurn.mockReset()
  })

  it('dispatches an imported agent, with the tools it was granted', async () => {
    h.discoverCompatibility.mockResolvedValue(withAgent as any)
    useClaudeCompat.setState({
      folders: { [FOLDER]: { enabled: true } },
      skillRoots: [],
    } as any)
    await renderRoute()

    const deps = await runOneTurn()
    const result = await deps.dispatch(
      call('task', { subagent_name: 'reviewer', description: 'look at it' })
    )

    // It ran: an unknown agent would have come back as an error naming it.
    expect(result.output).not.toContain("unknown subagent 'reviewer'")
  })

  it('will not let a repository redefine an agent the user saved', async () => {
    h.listSubagents.mockResolvedValue([
      {
        name: 'reviewer',
        description: 'the user’s own',
        system_prompt: 'You are the saved one.',
        allowed_tools: null,
        model: null,
      },
    ] as any)
    h.discoverCompatibility.mockResolvedValue(withAgent as any)
    useClaudeCompat.setState({
      folders: { [FOLDER]: { enabled: true } },
      skillRoots: [],
    } as any)
    await renderRoute()
    await openSessionDetails()

    // The saved definition keeps the name; the imported one is reported as a
    // duplicate rather than quietly losing. Waited for as one condition: the
    // saved list and the repository scan arrive independently, and asserting
    // the second as soon as the first had rendered raced them.
    await waitFor(() => {
      const section = screen.getByTestId('cowork-compat')
      expect(section).toHaveTextContent('reviewer')
      expect(section).toHaveTextContent('duplicate')
    })
  })

  it('reports a local MCP server it cannot confine rather than running it', async () => {
    h.discoverCompatibility.mockResolvedValue({
      instructions: [],
      skills: [],
      agents: [],
      mcp: [
        {
          name: 'deployer',
          source: 'project',
          path: `${FOLDER}/.mcp.json`,
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
          envNames: ['TOKEN'],
        },
      ],
      inert: [],
    } as any)
    useClaudeCompat.setState({
      folders: { [FOLDER]: { enabled: true } },
      skillRoots: [],
    } as any)
    await renderRoute()
    await openSessionDetails()

    const section = await screen.findByTestId('cowork-compat')
    expect(section).toHaveTextContent('deployer')
    // The names it would be given are shown with the question, because
    // allowing a server without saying what it gets is not a question anyone
    // can answer.
    expect(section).toHaveTextContent('TOKEN')
  })
})

describe('the folder the session is bound to', () => {
  it('stops a run when the folder is taken away mid-turn', async () => {
    await renderRoute()
    const deps = await runOneTurn()

    act(() => {
      useCoworkSessions.getState().setFolder(SESSION, null)
    })
    const result = await deps.dispatch(call('read', { path: 'a.ts' }))

    expect(result.isError).toBe(true)
    expect(h.executeAgentTool).not.toHaveBeenCalled()
  })

  it('attaches what the picker returned and authorizes direct edits', async () => {
    seedSession({ folder: null })
    h.pickFolder.mockResolvedValue('/another/repo')
    await renderRoute()

    await userEvent.click(
      screen.getByRole('button', { name: 'common:workspace.a11yNoFolder' })
    )
    await userEvent.click(await screen.findByText('common:workspace.attach'))

    await waitFor(() =>
      expect(
        useCoworkSessions.getState().sessions.find((one) => one.id === SESSION)
          ?.folder
      ).toBe('/another/repo')
    )
    await waitFor(() =>
      expect(h.directEditAuthorize).toHaveBeenCalledWith(
        '/data',
        SESSION,
        '/another/repo'
      )
    )
  })
})

const untilStopped = (signal: AbortSignal) =>
  new Promise((_, reject) => {
    const stopped = Object.assign(new Error('aborted'), { name: 'AbortError' })
    signal.addEventListener('abort', () => reject(stopped))
  })

// The record held a call of an earlier run that the transcript had lost. It was
// added below the rows of the run, and the page said for ten minutes that the
// model gave no reply to its result.
it('goes by the calls of the run, not by an old one the record adds', async () => {
  installInvoke({
    tool_activity_items: () => [
      { call: 'old', tool: 'read', event_type: 'tool', phase: 'succeeded', summary: 'a.ts', history: [] },
    ],
  })
  seedSession({ turns: PRIOR_TURNS })
  h.runTurn.mockImplementationOnce(async ({ deps, signal }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    deps.sink.onToolStart('t1', 'task')
    deps.sink.onToolStart('d1', 'todo')
    await untilStopped(signal)
  })
  await renderRoute()
  await userEvent.click(screen.getByTestId('submit'))
  await waitFor(() => expect(screen.getByTestId('run-status')).toHaveTextContent('tool:t1'))
  await act(async () => void (await new Promise((done) => setTimeout(done, 50))))
  expect(screen.getByTestId('run-status')).toHaveTextContent('tool:t1')
  await userEvent.click(screen.getByTestId('stop'))
})

describe('a folder that is attached while a run is going', () => {
  const written = () =>
    h.executeAgentTool.mock.calls.filter(([name]) => name === 'write').map((args) => args[3])
  const soon = (check: () => void) => waitFor(check, { timeout: 5000 })
  afterEach(() => h.runTurn.mockReset())

  it('may be edited by the run that goes on in it', async () => {
    seedSession({ folder: null })
    h.pickFolder.mockResolvedValue('/another/repo')
    h.runTurn.mockImplementation(async ({ deps, signal }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (h.runTurn.mock.calls.length === 1) await untilStopped(signal)
      await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    })
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await soon(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole('button', { name: 'common:workspace.a11yNoFolder' }))
    await userEvent.click(await screen.findByText('common:workspace.attach'))
    await userEvent.click(await screen.findByRole('button', { name: /workspace\.pendingNote/ }))
    await userEvent.click(await screen.findByText('common:workspace.pendingApplyNow'))

    await soon(() => expect(written()).toHaveLength(1))
    expect(written()[0]).toMatchObject({ readOnlyProject: '/another/repo', writeGrant: 'grant-1' })
    // Its run was stopped for the folder: the model is not told to leave the work.
    expect(h.runTurn.mock.calls[1][0].messages.filter(isAppNote)).toEqual([])
  })

  // Picked during a run, the folder was forgotten on the way to another page, and
  // the session went on in the old one without a word.
  it('is kept when the page is left, and what was sent waits for it', async () => {
    seedSession()
    h.pickFolder.mockResolvedValue('/another/repo')
    let finish = () => {}
    h.runTurn.mockImplementation(async ({ deps }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (h.runTurn.mock.calls.length === 1) await new Promise<void>((done) => (finish = done))
      else await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    })
    const view = await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await soon(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByRole('button', { name: /workspace\.a11yWithFolder/ }))
    await userEvent.click(await screen.findByText('common:workspace.change'))
    await soon(() =>
      expect(useCoworkSessions.getState().sessions[0].nextFolder).toBe('/another/repo')
    )
    act(() =>
      useMessageQueue.getState().enqueue(SESSION, { id: 'q', text: 'now this one', createdAt: 1 })
    )
    view.unmount()
    await act(async () => finish())
    await renderRoute()

    await soon(() => expect(written()).toHaveLength(1))
    expect(written()[0]).toMatchObject({ readOnlyProject: '/another/repo', writeGrant: 'grant-1' })
    expect(useCoworkSessions.getState().sessions[0]).toMatchObject({ folder: '/another/repo' })
    expect(useCoworkSessions.getState().sessions[0].nextFolder).toBeUndefined()
  })

  it('is not held for ever by a command left in the background', async () => {
    const job = { jobId: 'bash-0', command: 'npm run dev', finished: false }
    h.bashJobsList.mockResolvedValue([job])
    h.bashJobKill.mockImplementation(async () => {
      h.bashJobsList.mockResolvedValue([{ ...job, finished: true }])
      return { outcome: 'killed' }
    })
    seedSession()
    h.runTurn.mockImplementation(async () => {})
    await renderRoute()
    await soon(() => expect(h.bashJobsList).toHaveBeenCalled())
    await act(async () => {})
    // Picked during the run that left the command behind.
    act(() => useCoworkSessions.getState().holdFolder(SESSION, '/another/repo'))
    await userEvent.click(screen.getByTestId('submit'))
    // Not in the old folder: it waits, and the way out is offered.
    expect(h.runTurn).not.toHaveBeenCalled()
    expect(useMessageQueue.getState().getQueue(SESSION)).toHaveLength(1)

    await userEvent.click(screen.getByRole('button', { name: /workspace\.a11yWithFolder/ }))
    await userEvent.click(await screen.findByText('common:workspace.pendingApplyNow'))
    expect(h.bashJobKill).toHaveBeenCalledWith('bash-0', SESSION)
    await soon(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(useCoworkSessions.getState().sessions[0].folder).toBe('/another/repo')
    h.bashJobsList.mockResolvedValue([])
  })

  it('does not hold up what is sent after a run that began without the right to edit it', async () => {
    seedSession({ access: 'review-only' })
    let finish = () => {}
    h.runTurn.mockImplementation(async ({ deps }: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (h.runTurn.mock.calls.length === 1) await new Promise<void>((done) => (finish = done))
      else await deps.dispatch(call('write', { path: 'a.ts', content: 'x' }))
    })
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await soon(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    act(() => {
      useCoworkSessions.setState((s) => ({
        sessions: s.sessions.map((x) => ({ ...x, access: 'edit-folder' as const })),
      }))
      useMessageQueue.getState().enqueue(SESSION, { id: 'q', text: 'next', createdAt: 1 })
    })
    await act(async () => finish())

    await soon(() => expect(h.runTurn).toHaveBeenCalledTimes(2))
    await soon(() => expect(written()).toHaveLength(1))
    expect(written()[0]).toMatchObject({ writeGrant: 'grant-1' })
  })
})

describe('the branch shown for the attached folder', () => {
  // The chip names the branch in its tooltip (not as text beside the name).
  const branchShown = (b: string) =>
    screen.queryAllByText(new RegExp(b)).length > 0 ||
    document.querySelector(`[title*="${b}"]`) !== null
  it('ignores a branch answer for a folder no longer attached', async () => {
    let answerOld: (b: string) => void = () => {}
    installInvoke({
      agent_git_branch: (args: { project: string }) =>
        args.project === FOLDER
          ? new Promise<string>((r) => {
              answerOld = r
            })
          : 'branch-of-other',
    })
    seedSession()
    await renderRoute()

    // The folder changes while the first answer is still out.
    await act(async () => {
      useCoworkSessions.setState((s) => ({
        sessions: s.sessions.map((x) => ({ ...x, folder: '/other' })),
      }))
    })
    await waitFor(() =>
      expect(branchShown('branch-of-other')).toBe(true)
    )

    await act(async () => {
      answerOld('branch-of-repo')
    })
    expect(branchShown('branch-of-repo')).toBe(false)
    expect(branchShown('branch-of-other')).toBe(true)
  })
})

describe('two sessions side by side in split view', () => {
  const OTHER = 'session-in-pane'
  const session = (id: string) =>
    useCoworkSessions.getState().sessions.find((s) => s.id === id) as any

  /** The route's session (SESSION) on the left, OTHER in a pane beside it. */
  const renderSplit = async (turns: any[] = []) => {
    const base = { ...useCoworkSessions.getState().sessions[0], turns }
    useCoworkSessions.setState({
      sessions: [
        base,
        { ...base, id: OTHER, title: 'Other', created: 2, updated: 2 },
      ],
      currentId: SESSION,
    })
    useSplitConversation.setState({
      panes: [{ id: 'right', kind: 'cowork', refId: OTHER }],
    } as any)
    const view = render(
      <>
        <div data-testid="left">
          <PanePage />
        </div>
        <div data-testid="right">
          <CoworkPaneContext.Provider
            value={{ sessionId: OTHER, draftScope: 'pane:right' }}
          >
            <PaneChromeContext.Provider
              value={{ paneId: 'right', isActive: true, controls: null }}
            >
              <PanePage />
            </PaneChromeContext.Provider>
          </CoworkPaneContext.Provider>
        </div>
      </>
    )
    await act(async () => {
      await Promise.resolve()
    })
    return view
  }
  const inPane = (pane: 'left' | 'right', testId: string) =>
    screen
      .getByTestId(pane)
      .querySelector(`[data-testid="${testId}"]`) as HTMLElement

  beforeEach(() => {
    useCoworkRun.setState({ runs: {} } as any)
    useMessageQueue.setState({ queues: {} } as any)
  })
  afterEach(() => {
    useCoworkRun.setState({ runs: {} } as any)
    useMessageQueue.setState({ queues: {} } as any)
    useSplitConversation.setState({ panes: [] } as any)
  })

  // The folder, access and mode sit in the quiet row under a pane's composer,
  // as in the full layout, not as pills inside the input box.
  it('puts the folder, access and mode under the pane composer, not inside it', async () => {
    await renderSplit()
    const below = inPane('right', 'mock-below-left')
    const inside = inPane('right', 'mock-surface-controls')
    for (const id of ['cowork-access-selector', 'cowork-mode-selector']) {
      await waitFor(() =>
        expect(below.querySelector(`[data-testid="${id}"]`)).not.toBeNull()
      )
      expect(inside.querySelector(`[data-testid="${id}"]`)).toBeNull()
    }
    expect(below.querySelector('[data-variant="quiet"]')).not.toBeNull()
    expect(
      below.querySelector('[data-testid="cowork-mode-selector"]')!.className
    ).not.toContain('border-[0.8px]')
  })

  it("sends what is typed in the right pane to the right pane's session only", async () => {
    await renderSplit()
    h.text = 'go ahead'
    await userEvent.click(inPane('right', 'submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.sessionId).toBe(OTHER)
    await waitFor(() =>
      expect(JSON.stringify(session(OTHER).turns)).toContain('go ahead')
    )
    expect(session(SESSION).turns).toEqual([])
    // The pane does not take over the sidebar's selection.
    expect(useCoworkSessions.getState().currentId).toBe(SESSION)
  })

  it('sends each pane with its own session model, from its own picker under the composer', async () => {
    const mp = useModelProvider.getState() as any
    const other = { ...mp.selectedModel, id: 'local/other' }
    mp.providers[0].models.push(other)
    try {
      await renderSplit()
      act(() => {
        useCoworkSessions
          .getState()
          .setModel(SESSION, { provider: 'llamacpp', id: 'local/qwen' })
        useCoworkSessions
          .getState()
          .setModel(OTHER, { provider: 'llamacpp', id: 'local/other' })
      })
      // The model picker is under the composer in a pane too, not in the
      // pane's header.
      expect(inPane('right', 'cowork-pane-model-right')).toBeNull()

      h.text = 'right words'
      await userEvent.click(inPane('right', 'submit'))
      await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
      expect(h.transports.at(-1)?.sessionId).toBe(OTHER)
      expect(h.transports.at(-1)?.config.model.id).toBe('local/other')

      useCoworkRun.setState({ runs: {} } as any)
      h.text = 'left words'
      await userEvent.click(inPane('left', 'submit'))
      await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(2))
      expect(h.transports.at(-1)?.sessionId).toBe(SESSION)
      expect(h.transports.at(-1)?.config.model.id).toBe('local/qwen')
      // Neither pane moved the global selection.
      expect(mp.selectedModel.id).toBe('local/qwen')
    } finally {
      mp.providers[0].models.pop()
    }
  })

  it("still sends the left pane's message to the left session", async () => {
    await renderSplit()
    h.text = 'left words'
    await userEvent.click(inPane('left', 'submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.sessionId).toBe(SESSION)
    expect(JSON.stringify(session(OTHER).turns)).not.toContain('left words')
  })

  it("sends a message queued for the pane's session into that session", async () => {
    await renderSplit()
    act(() => {
      useMessageQueue.getState().enqueue(OTHER, {
        id: 'q1',
        text: 'queued for the pane',
        createdAt: 1,
      })
    })
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(h.transports.at(-1)?.sessionId).toBe(OTHER)
    await waitFor(() =>
      expect(JSON.stringify(session(OTHER).turns)).toContain(
        'queued for the pane'
      )
    )
    expect(session(SESSION).turns).toEqual([])
  })

  it("stops only the pane's own run from the pane's stop control", async () => {
    const release: Array<() => void> = []
    h.runTurn.mockImplementation(
      () => new Promise<void>((resolve) => release.push(resolve))
    )
    await renderSplit()
    await userEvent.click(inPane('left', 'submit'))
    await userEvent.click(inPane('right', 'submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(2))
    act(() => {
      const q = useMessageQueue.getState()
      q.enqueue(SESSION, { id: 'a', text: 'for left', createdAt: 1 })
      q.enqueue(OTHER, { id: 'b', text: 'for right', createdAt: 1 })
    })
    await userEvent.click(inPane('right', 'stop'))
    const queues = useMessageQueue.getState()
    expect(queues.getQueue(OTHER).every((m) => m.held)).toBe(true)
    expect(queues.getQueue(SESSION).some((m) => !m.held)).toBe(true)
    await act(async () => {
      for (const r of release) r()
    })
    h.runTurn.mockReset()
  })

  it("opens /new typed in the right pane in that pane, leaving the main pane as it was", async () => {
    await renderSplit(PRIOR_TURNS)
    await userEvent.click(inPane('right', 'slash-new'))
    const pane = useSplitConversation.getState().panes[0]
    expect(pane.kind).toBe('cowork')
    expect(pane.refId).not.toBe(OTHER)
    expect(pane.refId).not.toBe(SESSION)
    expect(session(pane.refId!)).toBeTruthy()
    expect(useCoworkSessions.getState().currentId).toBe(SESSION)
    // Nothing either pane showed was dropped.
    expect(session(SESSION)).toBeTruthy()
    expect(session(OTHER)).toBeTruthy()
  })

  it("restores the right pane's scroll position in the right pane's transcript", async () => {
    useCoworkView.setState({ scrollBySession: { [OTHER]: 222 } } as any)
    // What the route writes, recorded per element: jsdom does not scroll.
    const proto = HTMLElement.prototype as any
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    Object.defineProperty(proto, 'scrollTop', {
      configurable: true,
      get() {
        return Number(this.dataset.scrolledTo ?? 0)
      },
      set(v: number) {
        this.dataset.scrolledTo = String(v)
      },
    })
    try {
      await renderSplit(PRIOR_TURNS)
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(() => r(null)))
      })
      expect(inPane('right', 'scroller').dataset.scrolledTo).toBe('222')
      expect(inPane('left', 'scroller').dataset.scrolledTo).toBeUndefined()
    } finally {
      delete proto.scrollTop
      if (original) Object.defineProperty(Element.prototype, 'scrollTop', original)
      useCoworkView.setState({ scrollBySession: {} } as any)
    }
  })
})

describe('the scroll position, when the page goes away', () => {
  it("remembers each split pane's own position on unmount", async () => {
    useCoworkView.setState({ scrollBySession: {} } as any)
    const base = { ...useCoworkSessions.getState().sessions[0], turns: PRIOR_TURNS }
    useCoworkSessions.setState({
      sessions: [base, { ...base, id: 'pane-session', created: 2 }],
      currentId: SESSION,
    })
    const view = render(
      <>
        <div data-testid="left">
          <PanePage />
        </div>
        <div data-testid="right">
          <CoworkPaneContext.Provider value={{ sessionId: 'pane-session' }}>
            <PanePage />
          </CoworkPaneContext.Provider>
        </div>
      </>
    )
    await act(async () => {
      await Promise.resolve()
    })
    const scroller = (pane: string) =>
      screen
        .getByTestId(pane)
        .querySelector('[data-testid="scroller"]') as HTMLElement
    Object.defineProperty(scroller('left'), 'scrollTop', { value: 111 })
    Object.defineProperty(scroller('right'), 'scrollTop', { value: 222 })
    view.unmount()
    const remembered = useCoworkView.getState().scrollBySession
    expect(remembered[SESSION]).toBe(111)
    expect(remembered['pane-session']).toBe(222)
    useCoworkView.setState({ scrollBySession: {} } as any)
  })
})

describe('the window a run is planned for', () => {
  const mine = { model: { id: 'qwen3-4b', provider: 'mine' } }
  const binding = {
    provider: 'mine',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'qwen3-4b',
  }
  const run = async () => {
    const before = h.transports.length
    await userEvent.click(screen.getByTestId('submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalled())
    return h.transports[before]
  }
  beforeEach(() => {
    forgetAllServerLimits()
    h.runTurn.mockImplementation(async () => {})
  })
  afterEach(() => {
    h.runTurn.mockReset()
    forgetAllServerLimits()
  })

  // 14K tokens of tools and instructions left a 16K model no room to work.
  it('is the one its server states: a small one is sent fewer tools', async () => {
    h.serverWindow.mockResolvedValue(16384)
    seedSession(mine)
    await renderRoute()
    expect((await run()).fitTools).toHaveBeenCalledWith(expect.any(Array), 16384)
    expect(h.serverWindow).toHaveBeenCalledWith(binding.baseUrl, 'qwen3-4b', undefined)
  })

  it('is not the one its name suggests: a large one gets them all', async () => {
    h.serverWindow.mockResolvedValue(131072)
    seedSession(mine)
    await renderRoute()
    expect((await run()).fitTools).toHaveBeenCalledWith(expect.any(Array), 131072)
  })

  it('is the one an earlier run was refused at, when the server states none', async () => {
    rememberServerLimit(binding, {
      contextTokens: 100_000,
      requestTokens: 101_000,
      via: 'structured-field',
    })
    seedSession(mine)
    await renderRoute()
    // Not the 32,768 every Qwen3 is taken for.
    expect((await run()).fitTools).toHaveBeenCalledWith(expect.any(Array), 100_000)
  })

  // 13,000 tokens of tools whatever the task was: none could start in 16K.
  it('leaves tools out for a session of a campaign too, but not those it runs on', async () => {
    h.serverWindow.mockResolvedValue(16384)
    seedSession({ ...mine, campaign: { id: 'c1', role: 'coordinator' } })
    await renderRoute()
    const { config, fitTools } = await run()
    expect(config.slim).toBe('coordinator')
    expect(config.offerGroups).toEqual(['campaign'])
    expect(fitTools).toHaveBeenCalledWith(expect.any(Array), 16384)
  })
})

describe("a session whose saved model no longer resolves", () => {
  it("runs with the picker's model and saves it on the session", async () => {
    seedSession({ model: { provider: 'removed-provider', id: 'qwen3.8-27b' } })
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    expect(useCoworkSessions.getState().sessions[0].model).toEqual({
      provider: 'llamacpp',
      id: 'local/qwen',
    })
    expect(h.toast.error).not.toHaveBeenCalled()
  })
})

/**
 * Characterization of `runRequest`: the ordered calls and store writes of
 * one run, for each of its main paths. These pin current behaviour so the
 * orchestrator can be moved out of the route (lib/cowork/run) without any
 * change in call order or side effects. A diff here is a behaviour change.
 */
describe('a run its model has no room for', () => {
  const grow = 'common:outOfContextError.increaseContextSize'
  const refusal =
    'The estimated request exceeds the available context size. Most of it is the tool definitions.'
  afterEach(() => {
    h.runTurn.mockReset()
  })

  // "Try again" failed the same way, and so did a new session.
  it('offers a larger context, and goes on with it', async () => {
    h.runTurn.mockImplementationOnce(async () => {
      throw new UnfittableRequestError(refusal)
    })
    seedSession()
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await userEvent.click(await screen.findByText(grow))
    expect(h.updateModelSettings).toHaveBeenCalledWith('local/qwen', { ctx_len: 16384 })
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(2), { timeout: 3000 })
    expect(screen.queryByText(grow)).toBeNull()
  })

  it('does not where the server owns the window, or for another failure', async () => {
    h.runTurn.mockImplementationOnce(async () => {
      throw new UnfittableRequestError(refusal)
    })
    seedSession({ model: { id: 'qwen3-4b', provider: 'mine' } })
    await renderRoute()
    await userEvent.click(screen.getByTestId('submit'))
    await screen.findAllByText(/tool definitions/)
    expect(screen.queryByText(grow)).toBeNull()

    seedSession()
    h.runTurn.mockImplementationOnce(async () => {
      throw new Error('boom')
    })
    await userEvent.click(screen.getByTestId('submit'))
    await screen.findAllByText('boom')
    expect(screen.queryByText(grow)).toBeNull()
  })
})

describe('runRequest, characterized', () => {
  let trace: string[] = []
  const restore: Array<() => void> = []

  /** Wrap a store action so each call lands in the trace, then runs as before. */
  function wrapAction(store: any, name: string, label: (...a: any[]) => string) {
    const original = store.getState()[name]
    store.setState({
      [name]: (...a: any[]) => {
        trace.push(label(...a))
        return original(...a)
      },
    })
    restore.push(() => store.setState({ [name]: original }))
  }

  beforeEach(() => {
    trace = []
    wrapAction(useCoworkRun, 'startRun', () => 'startRun')
    wrapAction(useCoworkRun, 'finishRun', (_s, _r, ending) =>
      `finishRun:${ending ? ending.stoppedBy + (ending.errorText ? ':' + ending.errorText : '') : 'null'}`
    )
    wrapAction(useCoworkSessions, 'setRunBudget', (_s, budget) =>
      budget ? 'setRunBudget' : 'clearRunBudget'
    )
    wrapAction(useCoworkSessions, 'commitTurns', (_s, turns) =>
      `commitTurns:${turns.map((t: any) => t.role).join(',')}`
    )
    wrapAction(useToolApprovalRequests, 'requestApproval', (_id, tool) =>
      `requestApproval:${tool}`
    )
    h.executeAgentTool.mockImplementation(async (name: string) => {
      trace.push(`execute:${name}`)
      return { content: 'ok' }
    })
  })

  afterEach(() => {
    for (const r of restore.splice(0)) r()
    h.runTurn.mockReset()
  })

  const send = async () => {
    await userEvent.click(screen.getByTestId('submit'))
  }
  const settled = () =>
    waitFor(() => expect(trace.some((e) => e.startsWith('finishRun'))).toBe(true))

  it('happy path: claims, budgets, runs one turn, then commits and finishes', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementation(async () => {
      trace.push('runTurn')
    })
    await renderRoute()
    await send()
    await settled()
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'clearRunBudget',
      'commitTurns:user',
      'finishRun:null',
    ])
    expect(useCoworkRun.getState().runs[SESSION]).toBeUndefined()
  })

  it('refusal: a model that cannot call tools is refused before the run is claimed', async () => {
    seedSession({ turns: PRIOR_TURNS })
    const model = (useModelProvider as any).getState().selectedModel
    const caps = model.capabilities
    model.capabilities = []
    try {
      await renderRoute()
      await send()
      await waitFor(() => expect(h.toast.error).toHaveBeenCalled())
      expect(trace).toEqual([])
      expect(h.runTurn).not.toHaveBeenCalled()
      expect(useCoworkRun.getState().runs[SESSION]).toBeUndefined()
    } finally {
      model.capabilities = caps
    }
  })

  it('remote: a server session is sent there and never claims a local run', async () => {
    seedSession({ turns: PRIOR_TURNS, remote: true })
    await renderRoute()
    await send()
    await act(async () => {
      await Promise.resolve()
    })
    expect(trace).toEqual([])
    expect(h.runTurn).not.toHaveBeenCalled()
  })

  it('tool call: dispatches through the real gate between budget and commit', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementation(async ({ deps }: any) => {
      trace.push('runTurn')
      await deps.dispatch(call('read', { path: 'src/index.ts' }))
    })
    await renderRoute()
    await send()
    await settled()
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'execute:read',
      'clearRunBudget',
      'commitTurns:user',
      'finishRun:null',
    ])
  })

  it('cut off: goes on with a request that is not taken for one of the user', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementation(async ({ deps }: any) => {
      const text = 'It is printed with pri'
      const turns = [{ role: 'assistant', content: text }]
      deps.onStep({ step: 1, result: { text, toolCalls: [] }, turns, outcomes: new Map() })
      return { stoppedBy: 'done', answer: text, unfinished: 'cut' }
    })
    await renderRoute()
    await send()
    await userEvent.click(await screen.findByRole('button', { name: 'common:continue' }))
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(2))
    const request = h.runTurn.mock.calls[1][0].messages.at(-1)
    expect(JSON.stringify(request.parts)).toContain('It is printed with')
    expect(isAppNote(request)).toBe(true)
  })

  it('approval: a mutation in Ask mode waits for the user before it runs', async () => {
    seedSession({ turns: PRIOR_TURNS, mode: 'ask' })
    h.runTurn.mockImplementation(async ({ deps }: any) => {
      trace.push('runTurn')
      const pending = deps.dispatch(call('bash', { command: 'touch out.txt' }))
      await waitFor(() => expect(trace).toContain('requestApproval:bash'))
      trace.push('approved')
      useToolApprovalRequests.getState().allowPendingForThread(SESSION)
      await pending
    })
    await renderRoute()
    await send()
    await settled()
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'requestApproval:bash',
      'approved',
      'execute:bash',
      'clearRunBudget',
      'commitTurns:user',
      'finishRun:null',
    ])
  })

  it('stop: Stop mid-turn ends the run as aborted and holds the queue', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementation(async ({ signal }: any) => {
      trace.push('runTurn')
      await new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => {
          trace.push('aborted')
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    })
    await renderRoute()
    await send()
    await waitFor(() => expect(trace).toContain('runTurn'))
    act(() => {
      useMessageQueue.getState().enqueue(SESSION, { id: 'q', text: 'next', createdAt: 1 })
    })
    await userEvent.click(screen.getByTestId('stop'))
    await settled()
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'aborted',
      'clearRunBudget',
      'commitTurns:user',
      'finishRun:aborted',
    ])
    expect(useMessageQueue.getState().getQueue(SESSION).every((m) => m.held)).toBe(true)
  })

  it.each([
    ['is told so with the next message', () => send(), true],
    ['is not when "Continue" takes it up again', async () => userEvent.click(await screen.findByText('common:run.interruptedContinue')), false],
  ] as const)('stop: the model that was at work %s', async (_when, goOn, told) => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementationOnce(({ signal }: any) => untilStopped(signal))
    await renderRoute()
    await send()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(1))
    await userEvent.click(screen.getByTestId('stop'))
    await settled()
    await goOn()
    await waitFor(() => expect(h.runTurn).toHaveBeenCalledTimes(2))
    const messages = JSON.stringify(h.runTurn.mock.calls[1][0].messages)
    expect(messages.includes('Do not carry on with it')).toBe(told)
  })

  it('error: a fault in the loop ends the run as an error with its message', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.runTurn.mockImplementation(async () => {
      trace.push('runTurn')
      throw new Error('boom')
    })
    await renderRoute()
    await send()
    await settled()
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'clearRunBudget',
      'commitTurns:user',
      'finishRun:error:boom',
    ])
  })

  it('compaction: a context error folds history and records a compaction row', async () => {
    seedSession({ turns: PRIOR_TURNS })
    h.compactHistory = vi.fn(async (msgs: any[]) => {
      trace.push('compactHistory')
      return {
        messages: msgs.slice(-1),
        record: { at: 1, summarizedCount: 2, summary: 's' },
      }
    })
    let compacted: unknown = undefined
    h.runTurn.mockImplementation(async (opts: any) => {
      trace.push('runTurn')
      compacted = await opts.deps.compact(
        [
          { id: 'p1', role: 'user', parts: [{ type: 'text', text: 'earlier question' }] },
          { id: 'p2', role: 'assistant', parts: [{ type: 'text', text: 'earlier answer' }] },
          ...opts.messages,
        ],
        'context-error',
        new AbortController().signal,
        new Error('context length exceeded')
      )
    })
    await renderRoute()
    await send()
    await settled()
    expect(Array.isArray(compacted)).toBe(true)
    expect(trace).toEqual([
      'startRun',
      'setRunBudget',
      'runTurn',
      'compactHistory',
      'clearRunBudget',
      'commitTurns:user,assistant',
      'finishRun:null',
    ])
  })
})
