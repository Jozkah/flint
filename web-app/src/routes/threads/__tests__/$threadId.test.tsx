/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import React from 'react'
import { forgetAllServerLimits, serverReportedLimit } from '@/lib/contextLimitRecovery'

// -----------------------------------------------------------------------------
// Hoisted shared state + mocks (needed because vi.mock factory runs first)
// -----------------------------------------------------------------------------
const h = vi.hoisted(() => {
  const mockSendMessage = vi.fn()
  const mockRegenerate = vi.fn()
  const mockStop = vi.fn()
  const SMOKE_KEY = 'sk-live-abcdefghijklmnopqrstuvwxyz012345'
  const mockAddToolOutput = vi.fn()
  const mockSetChatMessages = vi.fn()
  const mockUpdateRag = vi.fn()
  const mockSetContinueFromContent = vi.fn()

  const chatState: { messages: any[]; status: string; error: Error | null } = {
    messages: [],
    status: 'ready',
    error: null,
  }

  const threadsState: any = {
    threads: {
      'thread-1': {
        id: 'thread-1',
        title: 'My Thread',
        metadata: {},
        assistants: [],
        model: { id: 'gpt-x', provider: 'openai' },
      },
    },
    // The chat in view, as the store has it once the route is mounted.
    currentThreadId: 'thread-1',
    setCurrentThreadId: vi.fn(),
    updateThread: vi.fn(),
  }
  const useThreadsMock: any = (selector: any) => selector(threadsState)
  useThreadsMock.getState = () => threadsState

  const messagesState: any = {
    setMessages: vi.fn(),
    addMessage: vi.fn(),
    updateMessage: vi.fn(),
    deleteMessage: vi.fn(),
    getMessages: vi.fn(() => []),
  }
  const useMessagesMock: any = (selector: any) => selector(messagesState)
  useMessagesMock.getState = () => messagesState

  const appStateState = {
    ragToolNames: new Set<string>(),
    mcpToolNames: new Set<string>(),
    tools: [] as Array<{ name: string; server?: string }>,
    setOomError: vi.fn(),
    setBackendError: vi.fn(),
    busyThreads: {} as Record<string, boolean>,
    embeddingThreads: {} as Record<string, boolean>,
    setThreadBusy: vi.fn(),
    setThreadEmbedding: vi.fn(),
    setThreadCancelToolCall: vi.fn(),
  }
  const useAppStateMock: any = (selector: any) => selector(appStateState)
  useAppStateMock.getState = () => appStateState

  const modelProviderState: any = {
    selectedModel: {
      id: 'gpt-x',
      capabilities: ['tools'],
      settings: {
        ctx_len: { controller_props: { value: 4096, max: 131072 } },
        auto_increase_ctx_len: { controller_props: { value: true } },
      },
    },
    selectedProvider: 'openai',
    getProviderByName: vi.fn((name: string) => ({
      provider: name,
      models: [
        {
          id: 'gpt-x',
          settings: {
            ctx_len: { controller_props: { value: 4096, max: 131072 } },
          },
        },
      ],
    })),
    updateProvider: vi.fn(),
  }
  const useModelProviderMock: any = (selector: any) => selector(modelProviderState)
  useModelProviderMock.getState = () => modelProviderState

  const chatSessionsState: any = {
    sessions: {},
    // One object per session, as the real store does: it keeps the data on the
    // session, or in a standalone map keyed by id. A fresh object per call
    // would make the route's `sessionData.tools` list vanish on every
    // re-render, which is a property of this mock and not of the store.
    sessionDataById: {} as Record<string, { tools: unknown[] }>,
    getSessionData: vi.fn((sessionId: string) => {
      if (!chatSessionsState.sessionDataById[sessionId]) {
        chatSessionsState.sessionDataById[sessionId] = {
          tools: [],
          turn: {
            toolAbort: { current: null },
            approvals: { current: new Map() },
            replyParent: { current: null },
            continues: { current: null },
          },
        }
      }
      return chatSessionsState.sessionDataById[sessionId]
    }),
  }
  const useChatSessionsMock: any = (selector: any) => selector(chatSessionsState)
  useChatSessionsMock.getState = () => chatSessionsState

  const attachmentsState: any = {
    getAttachments: vi.fn(() => []),
    clearAttachments: vi.fn(),
  }
  const useChatAttachmentsMock: any = (selector: any) => selector(attachmentsState)
  useChatAttachmentsMock.getState = () => attachmentsState

  const useAttachmentsState: any = { enabled: true, parseMode: 'auto' }
  const useAttachmentsMock: any = (selector: any) => selector(useAttachmentsState)
  useAttachmentsMock.getState = () => useAttachmentsState

  const toolAvailableState: any = {
    getDisabledToolsForThread: vi.fn(() => []),
    // ThreadConversation checks the global list before running a tool.
    getDisabledTools: vi.fn(() => []),
  }
  const useToolAvailableMock: any = (selector: any) => selector(toolAvailableState)
  useToolAvailableMock.getState = () => toolAvailableState

  const toolApprovalState: any = {
    approveToolForThread: vi.fn(),
    clearPendingForThread: vi.fn(),
    requestApproval: vi.fn().mockResolvedValue(true),
  }
  const useToolApprovalMock: any = (selector: any) => selector(toolApprovalState)
  useToolApprovalMock.getState = () => toolApprovalState
  // Transient approval store shares the same backing object so existing
  // toolApprovalState.requestApproval / clearPendingForThread refs keep working.
  const useToolApprovalRequestsMock: any = (selector: any) =>
    selector(toolApprovalState)
  useToolApprovalRequestsMock.getState = () => toolApprovalState

  const agentModeState: any = { agentThreads: {} }
  const useAgentModeMock: any = (selector: any) => selector(agentModeState)
  useAgentModeMock.getState = () => agentModeState

  const messageQueueState: any = {
    dequeue: vi.fn(() => null),
    dequeueReady: vi.fn(() => undefined),
    takeSteering: vi.fn(() => []),
    holdQueue: vi.fn(),
    getQueue: vi.fn(() => []),
    clearQueue: vi.fn(),
  }
  const useMessageQueueMock: any = (_selector: any) => undefined
  useMessageQueueMock.getState = () => messageQueueState

  return {
    mockSendMessage,
    mockRegenerate,
    mockStop,
    SMOKE_KEY,
    mockAddToolOutput,
    mockSetChatMessages,
    mockUpdateRag,
    mockSetContinueFromContent,
    chatState,
    threadsState,
    useThreadsMock,
    messagesState,
    useMessagesMock,
    appStateState,
    useAppStateMock,
    modelProviderState,
    useModelProviderMock,
    chatSessionsState,
    useChatSessionsMock,
    attachmentsState,
    useChatAttachmentsMock,
    useAttachmentsState,
    useAttachmentsMock,
    toolAvailableState,
    useToolAvailableMock,
    toolApprovalState,
    useToolApprovalMock,
    useToolApprovalRequestsMock,
    agentModeState,
    useAgentModeMock,
    messageQueueState,
    useMessageQueueMock,
  }
})

// -----------------------------------------------------------------------------
// Module mocks
// -----------------------------------------------------------------------------

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/threads/$threadId' }),
  useParams: () => ({ threadId: 'thread-1' }),
  useSearch: () => ({ threadModel: undefined }),
  useNavigate: () => vi.fn(),
}))

vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: any) => <div data-testid="header-page">{children}</div>,
}))

vi.mock('@/containers/DropdownModelProvider', () => ({
  default: ({ model }: any) => (
    <div data-testid="model-dropdown">{model ? model.id : 'no-model'}</div>
  ),
}))

vi.mock('@/containers/ChatInput', () => ({
  default: ({ onSubmit, onStop, chatStatus, modelControl }: any) => (
    <div data-testid="chat-input">
      {modelControl}
      <span data-testid="chat-status">{chatStatus}</span>
      <button
        data-testid="chat-send"
        onClick={() => onSubmit('hello world', undefined)}
      >
        send
      </button>
      <button data-testid="chat-stop" onClick={() => onStop()}>
        stop
      </button>
    </div>
  ),
}))

vi.mock('@/containers/MessageItem', () => ({
  MessageItem: ({
    message,
    versionInfo,
    view,
    actions: { onRegenerate, onEdit, onDelete, onSwitchVersion } = {},
  }: any) => (
    <div
      data-testid={`message-${message.id}`}
      data-role={message.role}
      data-goes-on={view?.runGoesOn || undefined}
    >
      <span>{message.id}</span>
      {versionInfo && (
        <span data-testid={`version-${message.id}`}>
          {versionInfo.index}/{versionInfo.count}
        </span>
      )}
      <button
        data-testid={`prev-${message.id}`}
        onClick={() => onSwitchVersion?.(message.id, -1)}
      >
        prev
      </button>
      <button
        data-testid={`regen-${message.id}`}
        onClick={() => onRegenerate(message.id)}
      >
        regen
      </button>
      <button
        data-testid={`edit-${message.id}`}
        onClick={() => onEdit(message.id, 'edited text')}
      >
        edit
      </button>
      <button
        data-testid={`del-${message.id}`}
        onClick={() => onDelete(message.id)}
      >
        del
      </button>
    </div>
  ),
}))

vi.mock('@/components/ai-elements/conversation', () => ({
  Conversation: ({ children }: any) => <div>{children}</div>,
  ConversationContent: ({ children }: any) => <div>{children}</div>,
  ConversationScrollButton: () => <div data-testid="scroll-btn" />,
}))

vi.mock('@/components/ai-elements/shimmer', () => ({
  Shimmer: ({ children }: any) => <div data-testid="shimmer">{children}</div>,
}))

vi.mock('@/components/PromptProgress', () => ({
  PromptProgress: () => <div data-testid="prompt-progress" />,
}))

vi.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: any) => (
    <button onClick={onClick}>{children}</button>
  ),
}))

vi.mock('@tabler/icons-react', () => ({
  IconAlertCircle: () => <span />,
  IconRefresh: () => <span />,
}))

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  cn:(...classes: any[]) => classes.filter(Boolean).join(' '),
}))

vi.mock('@/containers/WhatJanIsUsing', () => ({
  WhatJanIsUsing: () => null,
  WhatJanIsUsingToggle: () => null,
  WhatJanIsUsingPanel: () => null,
}))

vi.mock('@/lib/instructionTemplate', () => ({
  renderInstructions: (i: string) => `rendered:${i}`,
}))

vi.mock('@/lib/extension', () => ({
  ExtensionManager: {
    getInstance: () => ({
      get: () => ({
        listAttachmentsForProject: vi.fn().mockResolvedValue([]),
      }),
    }),
  },
}))

vi.mock('@/lib/messages', () => ({
  mergeSettledToolParts: () => null,
  countTerminalToolParts: () => 0,
  threadMessageIsEmpty: () => false,
  convertThreadMessagesToUIMessages: (msgs: any[]) =>
    msgs.map((m) => ({
      id: m.id,
      role: m.role,
      parts: [{ type: 'text', text: m.content?.[0]?.text?.value ?? '' }],
    })),
  extractContentPartsFromUIMessage: (msg: any) =>
    msg.parts
      .filter((p: any) => p.type === 'text')
      .map((p: any) => ({ type: 'text', text: { value: p.text, annotations: [] } })),
  uiMessageHasMeaningfulContent: (msg: any) =>
    !!msg?.parts?.some(
      (p: any) => (p.type === 'text' || p.type === 'reasoning') && p.text?.trim()
    ),
}))

vi.mock('@/lib/completion', () => ({
  newUserThreadContent: (threadId: string, text: string, _a: any, id: string) => ({
    id,
    thread_id: threadId,
    role: 'user',
    content: [{ type: 'text', text: { value: text, annotations: [] } }],
    metadata: {},
  }),
}))

vi.mock('@/lib/attachmentProcessing', () => ({
  processAttachmentsForSend: vi
    .fn()
    .mockResolvedValue({ processedAttachments: [], hasEmbeddedDocuments: false }),
}))

vi.mock('@/lib/thread-title-summarizer', () => ({
  generateThreadTitle: vi.fn().mockResolvedValue('Short title'),
}))

vi.mock('@/types/attachment', () => ({
  createImageAttachment: (x: any) => ({ type: 'image', ...x }),
}))

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateId: () => 'gen-id',
  lastAssistantMessageIsCompleteWithToolCalls: () => false,
}))

vi.mock('zustand/react/shallow', () => ({
  useShallow: (fn: any) => fn,
}))

vi.mock('@/hooks/use-chat', () => ({
  useChat: (_args: any) => {
    ;(h as any).capturedOnFinish = _args?.onFinish
    ;(h as any).capturedOnToolCall = _args?.onToolCall
    return {
      messages: h.chatState.messages,
      status: h.chatState.status,
      error: h.chatState.error,
      sendMessage: h.mockSendMessage,
      regenerate: h.mockRegenerate,
      setMessages: h.mockSetChatMessages,
      stop: h.mockStop,
      addToolOutput: h.mockAddToolOutput,
      updateRagToolsAvailability: h.mockUpdateRag,
      setContinueFromContent: h.mockSetContinueFromContent,
      compactNow: (...args: any[]) => (h as any).mockCompactNow?.(...args),
      sideQuestion: (...args: any[]) => (h as any).mockSideQuestion?.(...args),
    }
  },
}))

vi.mock('@/hooks/useThreads', () => ({ useThreads: h.useThreadsMock }))
vi.mock('@/hooks/useMessages', () => ({ useMessages: h.useMessagesMock }))
vi.mock('@/hooks/useTools', () => ({ useTools: vi.fn() }))
vi.mock('@/hooks/useAppState', () => ({ useAppState: h.useAppStateMock }))
vi.mock('@/hooks/useModelProvider', () => ({ useModelProvider: h.useModelProviderMock }))
vi.mock('@/stores/chat-session-store', () => ({
  useChatSessions: h.useChatSessionsMock,
  isSessionBusy: () => false,
}))
// The redaction seam. `@/lib/redactToolOutput` itself is NOT mocked: the point
// of the test below is that the route routes tool output through it, so only
// the IPC call underneath is replaced.
vi.mock('@janhq/tauri-plugin-agent-tools-api', () => ({
  secretsRedact: (text: string) =>
    Promise.resolve(text.split(h.SMOKE_KEY).join('sk-[redacted]')),
  memoryProposalsList: () => Promise.resolve([]),
  memoryProposalResolve: () => Promise.resolve(null),
}))
vi.mock('@/hooks/useChatAttachments', () => ({
  useChatAttachments: h.useChatAttachmentsMock,
  NEW_THREAD_ATTACHMENT_KEY: '__new-thread__',
}))
vi.mock('@/hooks/useAttachments', () => ({ useAttachments: h.useAttachmentsMock }))
vi.mock('@/hooks/useToolAvailable', () => ({ useToolAvailable: h.useToolAvailableMock }))
vi.mock('@/hooks/useToolApproval', () => ({ useToolApproval: h.useToolApprovalMock }))
vi.mock('@/hooks/useToolApprovalRequests', () => ({
  useToolApprovalRequests: h.useToolApprovalRequestsMock,
  // The chat shows approvals a subagent raises; none exist in these tests.
  allApprovalRequests: () => [],
}))
vi.mock('@/hooks/useAgentMode', () => ({ useAgentMode: h.useAgentModeMock }))
vi.mock('@/stores/message-queue-store', () => ({ useMessageQueue: h.useMessageQueueMock }))

vi.mock('@/hooks/useAutoScroll', () => ({
  useAutoScroll: () => ({
    containerRef: { current: null },
    isAtBottom: true,
    handleScroll: vi.fn(),
    scrollToBottom: vi.fn(),
    forceScrollToBottom: vi.fn(),
    reset: vi.fn(),
  }),
}))

vi.mock('@janhq/core', () => ({
  MessageStatus: { Ready: 'ready' },
  ChatCompletionRole: { Assistant: 'assistant', User: 'user' },
  ContentType: { Text: 'text' },
  ExtensionTypeEnum: { VectorDB: 'vectorDB' },
  VectorDBExtension: class {},
}))

vi.mock('@/constants/chat', () => ({
  SESSION_STORAGE_PREFIX: { INITIAL_MESSAGE: 'initial-message-' },
  TEMPORARY_CHAT_ID: 'temporary-chat',
  TEMPORARY_CHAT_QUERY_ID: 'temporary-chat',
}))

vi.mock('@/utils/error', async (importOriginal) => ({
  // Keep the real parsers: the context banner calls them once an error is
  // present, and a mock that dropped them made that path untestable.
  ...(await importOriginal<typeof import('@/utils/error')>()),
  OUT_OF_CONTEXT_SIZE: 'OUT_OF_CONTEXT_SIZE',
}))

// -----------------------------------------------------------------------------
// Import component AFTER mocks
// -----------------------------------------------------------------------------
import { Route } from '../$threadId'
import { getServiceHub } from '@/hooks/useServiceHub'
import { chatActionsFor, composerFor } from '@/lib/remote/composer'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'
import { __testing as chatLoopGuard } from '@/lib/chatLoopGuard'

// The global setup mock is a shared object, so an overridden factory has to be
// put back or it leaks into every later test.
const hub = getServiceHub() as unknown as Record<string, unknown>
const realMcp = hub.mcp

const renderComponent = () => {
  const Component = Route.component as React.ComponentType
  return render(<Component />)
}

describe('ThreadDetail route', () => {
  beforeEach(() => {
    // Every test reuses one thread and one assistant message id; the loop
    // guard's per-turn history must not carry failures from one to the next.
    chatLoopGuard.reset()
    vi.clearAllMocks()
    h.chatState.messages = []
    h.chatState.status = 'ready'
    h.chatState.error = null
    h.threadsState.threads['thread-1'] = {
      id: 'thread-1',
      title: 'My Thread',
      metadata: {},
      assistants: [],
      model: { id: 'gpt-x', provider: 'openai' },
    }
    h.threadsState.setCurrentThreadId = vi.fn()
    h.threadsState.updateThread = vi.fn()
    h.messagesState.getMessages = vi.fn(() => [
      {
        id: 'u1',
        role: 'user',
        content: [{ type: 'text', text: { value: 'hi', annotations: [] } }],
      },
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: { value: 'hello', annotations: [] } }],
      },
    ])
    h.messagesState.addMessage = vi.fn()
    h.messagesState.updateMessage = vi.fn()
    h.messagesState.deleteMessage = vi.fn()
    h.messagesState.setMessages = vi.fn()
    // Fresh session data per test, still one object per session within a test.
    h.chatSessionsState.sessionDataById = {}
    h.messageQueueState.dequeue = vi.fn(() => null)
    h.messageQueueState.clearQueue = vi.fn()
    h.agentModeState.agentThreads = {}
    h.modelProviderState.selectedProvider = 'openai'
    h.appStateState.oomError = undefined
    h.appStateState.ragToolNames = new Set<string>()
    h.appStateState.mcpToolNames = new Set<string>()
    h.appStateState.tools = []
    h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
    hub.mcp = realMcp
    useToolCallRuntime.getState().reset()
    sessionStorage.clear()
  })

  it('validateSearch returns threadModel from search params', () => {
    const searchModel = { id: 'm1', provider: 'p1' }
    const result = (Route as any).validateSearch({ threadModel: searchModel })
    expect(result.threadModel).toEqual(searchModel)
  })

  it('validateSearch handles missing threadModel', () => {
    const result = (Route as any).validateSearch({})
    expect(result.threadModel).toBeUndefined()
  })

  it('renders header, model dropdown, and chat input', () => {
    renderComponent()
    expect(screen.getByTestId('header-page')).toBeInTheDocument()
    expect(screen.getByTestId('model-dropdown')).toHaveTextContent('gpt-x')
    expect(screen.getByTestId('chat-input')).toBeInTheDocument()
    expect(screen.getByTestId('chat-status')).toHaveTextContent('ready')
  })

  it('sets current thread id on mount and resets on unmount', () => {
    const { unmount } = renderComponent()
    expect(h.threadsState.setCurrentThreadId).toHaveBeenCalledWith('thread-1')
    unmount()
    expect(h.threadsState.setCurrentThreadId).toHaveBeenLastCalledWith(undefined)
  })

  // The question stays with the chat and is answered on return.
  it('leaves this thread pending tool approvals alone on unmount', () => {
    const { unmount } = renderComponent()
    unmount()
    expect(h.toolApprovalState.clearPendingForThread).not.toHaveBeenCalled()
  })

  it('renders messages passed through useChat', () => {
    h.chatState.messages = [
      { id: 'm-a', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'm-b', role: 'assistant', parts: [{ type: 'text', text: 'yo' }] },
    ]
    renderComponent()
    expect(screen.getByTestId('message-m-a')).toBeInTheDocument()
    expect(screen.getByTestId('message-m-b')).toBeInTheDocument()
  })

  it('does not take a reply the user steered for one that ended there', () => {
    h.chatState.messages = [
      { id: 'm-a', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'm-b', role: 'assistant', parts: [{ type: 'tool-read', state: 'output-available' }] },
      { id: 'm-c', role: 'user', metadata: { steered: true }, parts: [{ type: 'text', text: 'no, the other file' }] },
      { id: 'm-d', role: 'assistant', parts: [{ type: 'text', text: 'yo' }] },
    ]
    renderComponent()
    expect(screen.getByTestId('message-m-b').dataset.goesOn).toBe('true')
    expect(screen.getByTestId('message-m-d').dataset.goesOn).toBeUndefined()
  })

  it('submits user text via ChatInput -> sendMessage', async () => {
    renderComponent()
    await act(async () => {
      screen.getByTestId('chat-send').click()
    })
    await waitFor(() => {
      expect(h.mockSendMessage).toHaveBeenCalled()
    })
    expect(h.messagesState.addMessage).toHaveBeenCalled()
  })

  it('invokes stop when ChatInput calls onStop', () => {
    renderComponent()
    screen.getByTestId('chat-stop').click()
    expect(h.mockStop).toHaveBeenCalled()
  })

  it('regenerate from a user message calls regenerate with its id', () => {
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]
    renderComponent()
    screen.getByTestId('regen-u1').click()
    expect(h.mockRegenerate).toHaveBeenCalledWith({ messageId: 'u1' })
  })

  it('regenerate from an assistant message keeps the prior version (no delete)', () => {
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]
    renderComponent()
    screen.getByTestId('regen-a1').click()
    // Versioning: the old reply is preserved, parent links are backfilled.
    expect(h.messagesState.deleteMessage).not.toHaveBeenCalled()
    expect(h.messagesState.updateMessage).toHaveBeenCalled()
    expect(h.mockRegenerate).toHaveBeenCalledWith({ messageId: 'a1' })
  })

  it('edit on a user message forks a new version and regenerates', () => {
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]
    renderComponent()
    screen.getByTestId('edit-u1').click()
    // A new sibling version is added; the original branch is not deleted.
    expect(h.messagesState.addMessage).toHaveBeenCalled()
    expect(h.messagesState.updateMessage).toHaveBeenCalled()
    expect(h.mockSetChatMessages).toHaveBeenCalled()
    expect(h.messagesState.deleteMessage).not.toHaveBeenCalled()
    expect(h.mockRegenerate).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: expect.any(String) })
    )
  })

  it('edit on an assistant message updates without regenerating', () => {
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
    ]
    renderComponent()
    screen.getByTestId('edit-a1').click()
    expect(h.messagesState.updateMessage).toHaveBeenCalled()
    expect(h.mockRegenerate).not.toHaveBeenCalled()
  })

  it('shows a version chip and switches branches without regenerating', () => {
    const branched = [
      {
        id: 'u1',
        role: 'user',
        created_at: 1,
        content: [{ type: 'text', text: { value: 'hi', annotations: [] } }],
        metadata: { parentId: null },
      },
      {
        id: 'a1a',
        role: 'assistant',
        created_at: 2,
        content: [{ type: 'text', text: { value: 'v1', annotations: [] } }],
        metadata: { parentId: 'u1' },
      },
      {
        id: 'a1b',
        role: 'assistant',
        created_at: 3,
        content: [{ type: 'text', text: { value: 'v2', annotations: [] } }],
        metadata: { parentId: 'u1' },
      },
    ]
    h.messagesState.messages = { 'thread-1': branched }
    h.messagesState.getMessages = vi.fn(() => branched)
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1b', role: 'assistant', parts: [{ type: 'text', text: 'v2' }] },
    ]
    renderComponent()
    // The active (newest) reply shows as version 2 of 2.
    expect(screen.getByTestId('version-a1b').textContent).toBe('2/2')
    screen.getByTestId('prev-a1b').click()
    // Switching pins the parent's active child and re-renders, no regeneration.
    expect(h.messagesState.updateMessage).toHaveBeenCalled()
    expect(h.mockSetChatMessages).toHaveBeenCalled()
    expect(h.mockRegenerate).not.toHaveBeenCalled()
  })

  it('clears an active banner error when switching versions so a healthy assistant is not hidden', () => {
    // A prior turn left a router OOM banner active. Without clearing it on
    // switch, the render filter blanks the last assistant of whatever branch we
    // land on, leaving only user messages visible.
    h.modelProviderState.selectedProvider = 'llamacpp'
    h.appStateState.oomError = 'router crashed'
    const branched = [
      {
        id: 'u1',
        role: 'user',
        created_at: 1,
        content: [{ type: 'text', text: { value: 'hi', annotations: [] } }],
        metadata: { parentId: null },
      },
      {
        id: 'a1a',
        role: 'assistant',
        created_at: 2,
        content: [{ type: 'text', text: { value: 'v1', annotations: [] } }],
        metadata: { parentId: 'u1' },
      },
      {
        id: 'a1b',
        role: 'assistant',
        created_at: 3,
        content: [{ type: 'text', text: { value: 'v2', annotations: [] } }],
        metadata: { parentId: 'u1' },
      },
    ]
    h.messagesState.messages = { 'thread-1': branched }
    h.messagesState.getMessages = vi.fn(() => branched)
    // a1b is rendered mid-list (a trailing user turn keeps it off the
    // last-message filter) so its version nav stays clickable.
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      { id: 'a1b', role: 'assistant', parts: [{ type: 'text', text: 'v2' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'more' }] },
    ]
    renderComponent()
    screen.getByTestId('prev-a1b').click()
    expect(h.appStateState.setOomError).toHaveBeenCalledWith(undefined)
    expect(h.mockRegenerate).not.toHaveBeenCalled()
  })

  it('onFinish links a new assistant to the active user turn in a branched thread (never null parent)', () => {
    // Regression for #8357: once a thread is branched, a lost pending-parent ref
    // must not persist the assistant with parentId:null (which computeActivePath
    // drops as a phantom root, leaving "user messages in a row").
    const branched = [
      {
        id: 'u1',
        role: 'user',
        created_at: 1,
        content: [{ type: 'text', text: { value: 'hi', annotations: [] } }],
        metadata: { parentId: null },
      },
      {
        id: 'a1',
        role: 'assistant',
        created_at: 2,
        content: [{ type: 'text', text: { value: 'r1', annotations: [] } }],
        metadata: { parentId: 'u1' },
      },
      {
        id: 'u2',
        role: 'user',
        created_at: 3,
        content: [{ type: 'text', text: { value: 'again', annotations: [] } }],
        metadata: { parentId: 'a1' },
      },
    ]
    h.messagesState.getMessages = vi.fn(() => branched)
    renderComponent()

    act(() => {
      ;(h as any).capturedOnFinish({
        message: {
          id: 'a2',
          role: 'assistant',
          parts: [{ type: 'text', text: 'reply for u2' }],
          metadata: {},
        },
        isAbort: false,
      })
    })

    const added = h.messagesState.addMessage.mock.calls.map((c: any[]) => c[0])
    const persisted = added.find((m: any) => m.id === 'a2')
    expect(persisted).toBeTruthy()
    expect(persisted.metadata.parentId).toBe('u2')
    expect(persisted.metadata.parentId).not.toBeNull()
  })

  describe('tool-call approval requested early, execution stays in onFinish', () => {
    const toolCall = (id: string) => ({
      toolCall: { toolCallId: id, toolName: 'fetch', input: { url: 'x' } },
    })
    const finishWithToolCalls = () =>
      (h as any).capturedOnFinish({
        message: {
          id: 'a-tc',
          role: 'assistant',
          parts: [{ type: 'text', text: '' }],
          metadata: { finishReason: 'tool-calls' },
        },
        isAbort: false,
      })

    it('requests approval as soon as a tool call arrives, before onFinish', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      expect((h as any).capturedOnToolCall).toBeTypeOf('function')

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc1'))
      })

      // Popup is requested purely from the tool-call arrival, decoupled from onFinish.
      expect(h.toolApprovalState.requestApproval).toHaveBeenCalledWith(
        'tc1',
        'fetch',
        'thread-1',
        undefined,
        // The prompt describes the call from its arguments.
        expect.objectContaining({ input: { url: 'x' } })
      )
    })

    // The prompt offers to trust the whole server, so it needs to know which.
    it('passes the tool server along with the approval request', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.appStateState.tools = [{ name: 'fetch', server: 'fetch-server' }]
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc1'))
      })

      expect(h.toolApprovalState.requestApproval).toHaveBeenCalledWith(
        'tc1',
        'fetch',
        'thread-1',
        'fetch-server',
        expect.objectContaining({ input: { url: 'x' } })
      )
    })

    it('does NOT execute the tool from onToolCall (execution deferred to onFinish)', async () => {
      // Executing during streaming lands addToolResult on an incomplete message,
      // which suppresses auto-resubmit and makes the model appear to "stop".
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc1'))
      })

      expect(h.mockAddToolOutput).not.toHaveBeenCalled()
    })

    it('executes approved tools in onFinish so the completed message can auto-resubmit', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc2'))
      })
      await act(async () => {
        await finishWithToolCalls()
      })

      // Global setup mock resolves callTool to { error: '', content: [] }.
      expect(h.mockAddToolOutput).toHaveBeenCalledWith(
        expect.objectContaining({ toolCallId: 'tc2', tool: 'fetch' })
      )
    })

    // AH-041. The backend keeps the record of which MCP servers the user
    // trusts and refuses a call to any other, so an approval that happened in
    // the renderer has to be handed over as something the backend issued. The
    // assertion is that the call carries one -- not that the renderer decided.
    // janhq/jan#8777: with built-in web search off, a `web_search` call came
    // from an MCP server that exposes one. The name alone used to mark it as
    // Jan's own tool, so it skipped that server's approval prompt and was sent
    // to the native adapter instead of the server.
    it('treats an MCP server web_search as that server tool while built-in search is off', async () => {
      const { useWebSearchConfig } = await import('@/hooks/useWebSearchConfig')
      useWebSearchConfig.setState({ webSearchEnabled: false })
      h.appStateState.mcpToolNames = new Set(['web_search'])
      h.appStateState.tools = [{ name: 'web_search', server: 'mcp-search' }]
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      const allowOnceForServer = vi.fn().mockResolvedValue('ticket-web')
      const callTool = vi.fn().mockResolvedValue({ error: '', content: [] })
      hub.mcp = () => ({ callTool, allowOnceForServer }) as never
      try {
        renderComponent()
        await act(async () => {
          await (h as any).capturedOnToolCall({
            toolCall: {
              toolCallId: 'tcWeb',
              toolName: 'web_search',
              input: { query: 'x' },
            },
          })
        })
        await act(async () => {
          await finishWithToolCalls()
        })

        expect(h.toolApprovalState.requestApproval).toHaveBeenCalledWith(
          'tcWeb',
          'web_search',
          'thread-1',
          'mcp-search',
          expect.objectContaining({ input: { query: 'x' } })
        )
        expect(callTool).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: 'web_search',
            serverName: 'mcp-search',
          })
        )
      } finally {
        hub.mcp = realMcp
        useWebSearchConfig.setState({ webSearchEnabled: true })
      }
    })

    it('authorizes an MCP call with a ticket the backend issued', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.appStateState.tools = [{ name: 'fetch', server: 'files' }]
      const allowOnceForServer = vi.fn().mockResolvedValue('ticket-42')
      const callTool = vi.fn().mockResolvedValue({ error: '', content: [] })
      hub.mcp = () => ({ callTool, allowOnceForServer }) as never
      // The approval records which server definition it was for; the ticket
      // must be bound to that same definition.
      const takeApprovedFingerprint = vi.fn(() => 'sha256:files')
      ;(h.toolApprovalState as any).takeApprovedFingerprint = takeApprovedFingerprint
      try {
        renderComponent()
        await act(async () => {
          await (h as any).capturedOnToolCall(toolCall('tcTicket'))
        })
        await act(async () => {
          await finishWithToolCalls()
        })

        expect(allowOnceForServer).toHaveBeenCalledWith(
          'files',
          'fetch',
          'sha256:files'
        )
        expect(callTool).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: 'fetch',
            serverName: 'files',
            approvalTicket: 'ticket-42',
          })
        )
      } finally {
        hub.mcp = realMcp
      }
    })

    // AH-045. A transcript is a file that outlives the run and gets exported,
    // and a tool prints whatever it prints -- a `curl -v` trace, a config file
    // it read back. The credential must not reach the message store, and the
    // assertion is on what is absent, because a redactor that silently returns
    // its input passes any check for what is present.
    it('never persists a credential a tool printed', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      const callTool = vi.fn().mockResolvedValue({
        error: '',
        content: [{ type: 'text', text: `Authorization: ${h.SMOKE_KEY}` }],
      })
      hub.mcp = () => ({ callTool }) as never
      try {
        renderComponent()
        await act(async () => {
          await (h as any).capturedOnToolCall(toolCall('tcRedact'))
        })
        await act(async () => {
          await finishWithToolCalls()
        })

        const stored = JSON.stringify(h.mockAddToolOutput.mock.calls)
        expect(stored).not.toContain(h.SMOKE_KEY)
        // And the call still happened, so this cannot pass by doing nothing.
        expect(h.mockAddToolOutput).toHaveBeenCalledWith(
          expect.objectContaining({ toolCallId: 'tcRedact' })
        )
      } finally {
        hub.mcp = realMcp
      }
    })

    it('reuses the early approval instead of prompting twice', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc4'))
      })
      await act(async () => {
        await finishWithToolCalls()
      })

      expect(h.toolApprovalState.requestApproval).toHaveBeenCalledTimes(1)
    })

    // A tool result is injected into conversation history verbatim, so an
    // uncapped one can exhaust the context on its own (#8557). The budget the
    // model's own window affords is handed to the backend, which enforces it.
    it('caps the tool result against the active model context window', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      const callTool = vi.fn().mockResolvedValue({ error: '', content: [] })
      hub.mcp = () => ({ callTool }) as never
      renderComponent()

      const onToolCall = (
        h as { capturedOnToolCall: (arg: unknown) => Promise<void> }
      ).capturedOnToolCall
      await act(async () => {
        await onToolCall(toolCall('tc5'))
      })
      await act(async () => {
        await finishWithToolCalls()
      })

      const { maxOutputChars } = callTool.mock.calls[0][0]
      // 4096-token window in the harness: a fraction of it, not the whole thing.
      expect(maxOutputChars).toBeGreaterThan(0)
      expect(maxOutputChars).toBeLessThan(4096 * 3.5)
    })

    it('omits the cap when the model reports no context window', async () => {
      // Remote providers often don't; the user's configured ceiling then governs
      // alone rather than an invented budget silently clipping output.
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      const previousSettings = h.modelProviderState.selectedModel.settings
      h.modelProviderState.selectedModel.settings = {}
      const callTool = vi.fn().mockResolvedValue({ error: '', content: [] })
      hub.mcp = () => ({ callTool }) as never

      try {
        renderComponent()
        const onToolCall = (
          h as { capturedOnToolCall: (arg: unknown) => Promise<void> }
        ).capturedOnToolCall
        await act(async () => {
          await onToolCall(toolCall('tc6'))
        })
        await act(async () => {
          await finishWithToolCalls()
        })

        expect(callTool.mock.calls[0][0].maxOutputChars).toBeUndefined()
      } finally {
        h.modelProviderState.selectedModel.settings = previousSettings
      }
    })

    // A model can request several tools in one turn. They arrive together but
    // are executed one at a time, which is what the queue display depends on.
    describe('several tool calls in one turn', () => {
      const arrive = async (...ids: string[]) => {
        for (const id of ids) {
          await act(async () => {
            await (h as any).capturedOnToolCall(toolCall(id))
          })
        }
      }

      it('executes every call in the turn', async () => {
        h.appStateState.mcpToolNames = new Set(['fetch'])
        renderComponent()
        await arrive('tcA', 'tcB', 'tcC')
        await act(async () => {
          await finishWithToolCalls()
        })

        const ids = h.mockAddToolOutput.mock.calls.map(
          (c: any[]) => c[0].toolCallId
        )
        expect(ids).toEqual(['tcA', 'tcB', 'tcC'])
      })

      it('runs them one at a time, not concurrently', async () => {
        h.appStateState.mcpToolNames = new Set(['fetch'])
        const started: string[] = []
        let releaseFirst: (() => void) | undefined
        const callTool = vi.fn(({ arguments: args }: any) => {
          started.push(args.id)
          if (started.length === 1) {
            return new Promise((resolve) => {
              releaseFirst = () => resolve({ error: '', content: [] })
            })
          }
          return Promise.resolve({ error: '', content: [] })
        })
        hub.mcp = () => ({ callTool }) as never

        renderComponent()
        await act(async () => {
          await (h as any).capturedOnToolCall({
            toolCall: {
              toolCallId: 'tcA',
              toolName: 'fetch',
              input: { id: 'tcA' },
            },
          })
          await (h as any).capturedOnToolCall({
            toolCall: {
              toolCallId: 'tcB',
              toolName: 'fetch',
              input: { id: 'tcB' },
            },
          })
        })
        await act(async () => {
          await finishWithToolCalls()
        })

        // Second call must not have been dispatched while the first is pending.
        expect(started).toEqual(['tcA'])
        await act(async () => {
          releaseFirst?.()
        })
        expect(started).toEqual(['tcA', 'tcB'])
      })

      it('drains the runtime queue and times every call', async () => {
        h.appStateState.mcpToolNames = new Set(['fetch'])
        renderComponent()
        await arrive('tcA', 'tcB')
        await act(async () => {
          await finishWithToolCalls()
        })

        const runtime = useToolCallRuntime.getState()
        expect(runtime.queue).toEqual([])
        for (const id of ['tcA', 'tcB']) {
          expect(runtime.timings[id]?.startedAt).toBeDefined()
          expect(runtime.timings[id]?.endedAt).toBeDefined()
        }
      })

      it('keeps going when one call is denied', async () => {
        h.appStateState.mcpToolNames = new Set(['fetch'])
        h.toolApprovalState.requestApproval = vi.fn((id: string) =>
          Promise.resolve(id !== 'tcA')
        )
        renderComponent()
        await arrive('tcA', 'tcB')
        await act(async () => {
          await finishWithToolCalls()
        })

        const outputs = h.mockAddToolOutput.mock.calls.map((c: any[]) => c[0])
        expect(outputs[0]).toMatchObject({
          toolCallId: 'tcA',
          state: 'output-error',
        })
        expect(outputs[1]).toMatchObject({ toolCallId: 'tcB' })
        expect(outputs[1].state).not.toBe('output-error')
      })

      // A denied call never runs, so it has no duration -- but leaving it in
      // the queue would keep its card claiming it is waiting its turn.
      it('leaves nothing queued after a denied call', async () => {
        h.appStateState.mcpToolNames = new Set(['fetch'])
        h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(false)
        renderComponent()
        await arrive('tcA', 'tcB')
        await act(async () => {
          await finishWithToolCalls()
        })

        const runtime = useToolCallRuntime.getState()
        expect(runtime.queue).toEqual([])
        expect(runtime.timings['tcA']?.startedAt).toBeUndefined()
        expect(runtime.timings['tcA']?.endedAt).toBeDefined()
      })
    })

    it('marks the thread busy during onFinish execution and clears it when tools drain', async () => {
      h.appStateState.mcpToolNames = new Set(['fetch'])
      h.toolApprovalState.requestApproval = vi.fn().mockResolvedValue(true)
      renderComponent()

      await act(async () => {
        await (h as any).capturedOnToolCall(toolCall('tc5'))
      })
      await act(async () => {
        await finishWithToolCalls()
      })

      expect(h.appStateState.setThreadBusy).toHaveBeenCalledWith('thread-1', true)
      expect(h.appStateState.setThreadBusy).toHaveBeenLastCalledWith('thread-1', false)
    })
  })

  it('delete removes message from store and chat list', () => {
    h.chatState.messages = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ]
    renderComponent()
    screen.getByTestId('del-u1').click()
    expect(h.messagesState.deleteMessage).toHaveBeenCalledWith('thread-1', 'u1')
    expect(h.mockSetChatMessages).toHaveBeenCalled()
  })

  // janhq/jan#8495: deleting a message in a branched thread used to strand its
  // children behind a parent that no longer existed, so the rest of the
  // conversation vanished from the UI.
  it('delete re-links what hung below the message before removing it', () => {
    const text = (value: string) => [
      { type: 'text', text: { value, annotations: [] } },
    ]
    h.messagesState.getMessages = vi.fn(() => [
      { id: 'u1', role: 'user', created_at: 1, content: text('q1'), metadata: { parentId: null, activeChildId: 'a1' } },
      { id: 'a1', role: 'assistant', created_at: 2, content: text('r1'), metadata: { parentId: 'u1' } },
      { id: 'u2', role: 'user', created_at: 3, content: text('q2'), metadata: { parentId: 'a1' } },
      { id: 'a2', role: 'assistant', created_at: 4, content: text('r2'), metadata: { parentId: 'u2' } },
    ])
    h.chatState.messages = [
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'r1' }] },
    ]
    renderComponent()
    screen.getByTestId('del-a1').click()

    const updates = (h.messagesState.updateMessage as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0]
    )
    expect(updates.find((m) => m.id === 'u2')?.metadata?.parentId).toBe('u1')
    expect(updates.find((m) => m.id === 'u1')?.metadata?.activeChildId).toBe('u2')
    expect(h.messagesState.deleteMessage).toHaveBeenCalledWith('thread-1', 'a1')
  })

  // janhq/jan#8760: raising ctx_len for a server-owned window changed nothing
  // that was sent, so the button promised a fix that could not work.
  it('offers Increase Context Size only where Jan sets the window', () => {
    // Both strings are translated; the test's t() may return the key.
    const increaseLabel =
      /^(Increase Context Size|common:outOfContextError\.increaseContextSize)$/
    // The banner is driven by a context error stamped on the thread.
    h.messagesState.messages = {
      'thread-1': [
        {
          id: 'a1',
          role: 'assistant',
          content: [],
          metadata: { contextError: 'OUT_OF_CONTEXT_SIZE' },
        },
      ],
    }
    try {
      h.modelProviderState.selectedProvider = 'openai'
      const remote = renderComponent()
      expect(screen.queryByText(increaseLabel)).toBeNull()
      // The banner text is translated; the test's t() may return the key.
      expect(
        screen.getByText(/set by its server|errorBanner\.serverContext/)
      ).toBeInTheDocument()
      remote.unmount()

      h.modelProviderState.selectedProvider = 'llamacpp'
      renderComponent()
      expect(screen.getByText(increaseLabel)).toBeInTheDocument()
    } finally {
      delete h.messagesState.messages
    }
  })

  // Stored with the reply, it is shown again after a restart, and still stands
  // there when another model is picked. Whose window it names, nobody knows.
  it('does not take the window in an old refusal for that of the model picked now', () => {
    forgetAllServerLimits()
    h.messagesState.messages = {
      'thread-1': [
        {
          id: 'a1',
          role: 'assistant',
          content: [],
          metadata: {
            contextError:
              "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens.",
          },
        },
      ],
    }
    try {
      renderComponent()
      const { selectedProvider: provider, selectedModel } = h.modelProviderState
      const baseUrl = h.modelProviderState.getProviderByName(provider)?.base_url ?? ''
      expect(
        serverReportedLimit({ provider, baseUrl, model: selectedModel.id })
      ).toBeFalsy()
    } finally {
      delete h.messagesState.messages
    }
  })

  // janhq/jan#9393: a reply that fills a local model's context is resumed by
  // Increase Context Size from everything it generated, reasoning included,
  // and from the stored partial when nothing is held in memory.
  describe('Increase Context Size resumes the partial reply', () => {
    const increaseLabel =
      /^(Increase Context Size|common:outOfContextError\.increaseContextSize)$/

    // Clicks Increase Context Size and lets its delayed regenerate fire.
    const increaseContext = async () => {
      const realModels = hub.models as () => Record<string, unknown>
      hub.models = () => ({
        ...realModels(),
        updateModelSettings: vi.fn().mockResolvedValue(undefined),
      })
      vi.useFakeTimers()
      try {
        await act(async () => {
          screen.getByText(increaseLabel).click()
        })
        await act(async () => {
          vi.advanceTimersByTime(1000)
        })
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
        hub.models = realModels
      }
    }

    // A thinking model can fill the window while still reasoning: there is no
    // text yet, and the reasoning is what to resume from.
    it('replays the reasoning of a reply that filled the window', async () => {
      h.modelProviderState.selectedProvider = 'llamacpp'
      const message = {
        id: 'a-len',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'still thinking' }],
        metadata: {
          finishReason: 'length',
          usage: { inputTokens: 3000, outputTokens: 1096 },
        },
      }
      h.chatState.messages = [message]
      // The marks put on it while it is shown; what is read from disk is not it.
      h.mockSetChatMessages.mockImplementation((next: any) => {
        if (typeof next === 'function')
          h.chatState.messages = next(h.chatState.messages)
      })
      onTestFinished(() => void h.mockSetChatMessages.mockReset())
      renderComponent()
      act(() => {
        ;(h as any).capturedOnFinish({ message, isAbort: false, isError: false })
      })
      await waitFor(() =>
        expect(screen.getByText(increaseLabel)).toBeInTheDocument()
      )
      // The partial is kept as a stopped reply, not dropped.
      await waitFor(() =>
        expect(
          h.messagesState.addMessage.mock.calls.some(
            (c: any[]) => c[0].id === 'a-len' && c[0].metadata?.stopped
          )
        ).toBe(true)
      )

      await increaseContext()
      expect(h.mockSetContinueFromContent).toHaveBeenCalledWith({
        text: '',
        reasoning: 'still thinking',
      })
      expect(h.mockRegenerate).toHaveBeenCalledWith({ messageId: 'a-len' })
    })

    // After a restart nothing is held in memory; the stopped reply hydration
    // restored is resumed in place, reasoning and text both.
    it('resumes the stored stopped partial after a restart', async () => {
      h.modelProviderState.selectedProvider = 'llamacpp'
      h.messagesState.messages = {
        'thread-1': [
          {
            id: 'a-len',
            role: 'assistant',
            content: [],
            metadata: { contextError: 'OUT_OF_CONTEXT_SIZE' },
          },
        ],
      }
      h.messagesState.getMessages = vi.fn(() => [
        { id: 'u1', role: 'user', thread_id: 'thread-1', content: [], metadata: { parentId: null } },
        { id: 'a-len', role: 'assistant', thread_id: 'thread-1', content: [], metadata: { stopped: true, parentId: 'u1' } },
      ])
      h.chatState.messages = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'q' }] },
        {
          id: 'a-len',
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: 'thinking' },
            { type: 'text', text: 'partial answer' },
          ],
          metadata: { stopped: true, parentId: 'u1' },
        },
      ]
      try {
        renderComponent()
        await increaseContext()
        expect(h.mockSetContinueFromContent).toHaveBeenCalledWith({
          text: 'partial answer',
          reasoning: 'thinking',
        })
        expect(h.mockRegenerate).toHaveBeenCalledWith({ messageId: 'a-len' })

        // The resumed reply replaces the stored partial rather than forking a
        // second version of the same answer.
        act(() => {
          ;(h as any).capturedOnFinish({
            message: {
              id: 'a-new',
              role: 'assistant',
              parts: [{ type: 'text', text: 'partial answer, done' }],
              metadata: {},
            },
            isAbort: false,
            isError: false,
          })
        })
        expect(h.messagesState.deleteMessage).toHaveBeenCalledWith(
          'thread-1',
          'a-len'
        )
      } finally {
        delete h.messagesState.messages
      }
    })
  })

  it('shows PromptProgress while status is submitted', () => {
    h.chatState.status = 'submitted'
    renderComponent()
    expect(screen.getByTestId('prompt-progress')).toBeInTheDocument()
  })

  it('processes an initial message from sessionStorage on mount', async () => {
    sessionStorage.setItem(
      'initial-message-thread-1',
      JSON.stringify({ text: 'hello from storage' })
    )
    renderComponent()
    await waitFor(() => {
      expect(h.mockSendMessage).toHaveBeenCalled()
    })
    expect(sessionStorage.getItem('initial-message-thread-1')).toBeNull()
  })

  it('holds the queue on unmount instead of dropping what the user typed', () => {
    const { unmount } = renderComponent()
    h.messageQueueState.holdQueue.mockClear()
    unmount()
    expect(h.messageQueueState.holdQueue).toHaveBeenCalledWith('thread-1', { leaving: true })
    expect(h.messageQueueState.clearQueue).not.toHaveBeenCalled()
  })

  it('updates RAG tool availability based on thread/model capabilities', async () => {
    renderComponent()
    await waitFor(() => {
      expect(h.mockUpdateRag).toHaveBeenCalled()
    })
    const args = h.mockUpdateRag.mock.calls[0]
    expect(args[1]).toBe(true) // modelSupportsTools
    expect(args[2]).toBe(true) // ragFeatureAvailable
  })

  // Characterization of the conversation's pieces, written before they moved
  // into their own hooks and view: what it renders, what the queue sends and
  // holds, what compaction and side questions do, and where errors land.
  describe('characterization', () => {
    // useId values differ by tree position; they are not what is pinned here.
    const normalized = (html: string) =>
      html.replace(/(«|:)r[0-9a-z]+(»|:)|_r_[0-9a-z]+_/g, 'ID')

    it('renders the same tree', () => {
      h.chatState.messages = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
      ]
      const { container } = renderComponent()
      expect(normalized(container.innerHTML)).toMatchSnapshot()
    })

    it('renders the same tree with a context banner', () => {
      h.chatState.messages = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ]
      h.chatState.status = 'error'
      h.chatState.error = new Error(
        'the request exceeds the available context size, try increasing it'
      )
      const { container } = renderComponent()
      expect(normalized(container.innerHTML)).toMatchSnapshot()
    })

    it('holds the queue when the stream errors', () => {
      h.chatState.status = 'error'
      renderComponent()
      expect(h.messageQueueState.holdQueue).toHaveBeenCalledWith('thread-1')
    })

    it('sends the next queued message once the chat is ready', async () => {
      h.messageQueueState.dequeueReady = vi
        .fn()
        .mockReturnValueOnce({ text: 'queued one' })
        .mockReturnValue(undefined)
      renderComponent()
      await waitFor(() => {
        expect(h.mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ parts: [{ type: 'text', text: 'queued one' }] })
        )
      })
      expect(h.messagesState.addMessage).toHaveBeenCalled()
      h.messageQueueState.dequeueReady = vi.fn(() => undefined)
    })

    it('marks steering taken from the queue as steered', async () => {
      h.messageQueueState.takeSteering = vi
        .fn()
        .mockReturnValueOnce([{ text: 'a' }, { text: 'b' }])
        .mockReturnValue([])
      renderComponent()
      await waitFor(() => {
        expect(h.mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: 'text', text: 'a\n\nb' }],
            metadata: expect.objectContaining({ steered: true }),
          })
        )
      })
      h.messageQueueState.takeSteering = vi.fn(() => [])
    })

    // janhq/jan#9837: a queued or steered turn sent after a regenerate had no
    // branch link, so it and its reply were gone when the chat was reopened.
    it.each(['queued', 'steered'])(
      'links a %s message and its reply into the regenerated branch',
      async (how) => {
        const saved = (id: string, role: string, at: number, metadata: object) => ({
          id,
          role,
          created_at: at,
          content: [{ type: 'text', text: { value: id, annotations: [] } }],
          metadata,
        })
        h.messagesState.getMessages = vi.fn(() => [
          saved('u1', 'user', 1, { parentId: null, activeChildId: 'a2' }),
          saved('a1', 'assistant', 2, { parentId: 'u1' }),
          saved('a2', 'assistant', 3, { parentId: 'u1' }),
          ...h.messagesState.addMessage.mock.calls.map((c: any[]) => c[0]),
        ])
        if (how === 'steered') {
          h.messageQueueState.takeSteering = vi
            .fn()
            .mockReturnValueOnce([{ text: 'next' }])
            .mockReturnValue([])
        } else {
          h.messageQueueState.dequeueReady = vi
            .fn()
            .mockReturnValueOnce({ text: 'next' })
            .mockReturnValue(undefined)
        }
        renderComponent()
        await waitFor(() => expect(h.mockSendMessage).toHaveBeenCalled())
        act(() => {
          ;(h as any).capturedOnFinish({
            message: {
              id: 'b',
              role: 'assistant',
              parts: [{ type: 'text', text: 'reply' }],
              metadata: {},
            },
            isAbort: false,
          })
        })
        const [queued, reply] = h.messagesState.addMessage.mock.calls.map(
          (c: any[]) => c[0]
        )
        expect(queued.metadata.parentId).toBe('a2')
        expect(reply.metadata.parentId).toBe(queued.id)
        h.messageQueueState.takeSteering = vi.fn(() => [])
        h.messageQueueState.dequeueReady = vi.fn(() => undefined)
      }
    )

    it('keeps an edited first question as a version when only its reply was linked', async () => {
      const { chatActionsFor } = await import('@/lib/remote/composer')
      const saved = (id: string, role: string, at: number, metadata: object) => ({
        id,
        role,
        thread_id: 'thread-1',
        created_at: at,
        content: [{ type: 'text', text: { value: id, annotations: [] } }],
        metadata,
      })
      h.messagesState.getMessages = vi.fn(() => [
        saved('u1', 'user', 1, {}),
        saved('a1', 'assistant', 2, { parentId: 'u1' }),
      ])
      renderComponent()
      await waitFor(() => expect(chatActionsFor('thread-1')).not.toBeNull())
      act(() => chatActionsFor('thread-1')!.edit('u1', 'asked differently'))
      // Both questions start the chat: the first gets the link it never had.
      expect(h.messagesState.updateMessage).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'u1', metadata: expect.objectContaining({ parentId: null }) })
      )
      expect(h.messagesState.addMessage.mock.calls[0][0].metadata.parentId).toBeNull()
    })

    it('waits while the turn still has tools to settle', () => {
      h.appStateState.busyThreads = { 'thread-1': true }
      h.messageQueueState.dequeueReady = vi.fn(() => ({ text: 'later' }))
      renderComponent()
      expect(h.messageQueueState.dequeueReady).not.toHaveBeenCalled()
      h.appStateState.busyThreads = {}
      h.messageQueueState.dequeueReady = vi.fn(() => undefined)
    })

    it('registers a compactor that compacts the shown messages', async () => {
      const { requestChatCompaction } = await import('@/lib/chatCompaction')
      h.chatState.messages = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      ]
      ;(h as any).mockCompactNow = vi.fn().mockResolvedValue(null)
      const { unmount } = renderComponent()
      expect(requestChatCompaction('thread-1', 'the plan')).toBe(true)
      await waitFor(() =>
        expect((h as any).mockCompactNow).toHaveBeenCalledWith(
          h.chatState.messages,
          'the plan'
        )
      )
      unmount()
      expect(requestChatCompaction('thread-1')).toBe(false)
    })

    it('registers a side question that asks from the shown messages', async () => {
      const { requestChatSideQuestion } = await import('@/lib/chatCompaction')
      ;(h as any).mockSideQuestion = vi.fn().mockResolvedValue('an answer')
      const { unmount } = renderComponent()
      expect(requestChatSideQuestion('thread-1', 'why?')).toBe(true)
      await waitFor(() =>
        expect((h as any).mockSideQuestion).toHaveBeenCalledWith(
          h.chatState.messages,
          'why?'
        )
      )
      unmount()
    })

    it('stamps a stream error on the reply it belongs to', async () => {
      const { useMessageErrors } = await import('@/stores/message-errors')
      const stored = {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: { value: 'hello', annotations: [] } }],
        metadata: {},
      }
      h.messagesState.getMessages = vi.fn(() => [stored])
      h.chatState.messages = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'he' }] },
      ]
      h.chatState.status = 'error'
      h.chatState.error = new Error('provider said no')
      renderComponent()
      expect(useMessageErrors.getState().errors['a1']).toBeTruthy()
      expect(h.messagesState.updateMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'a1',
          metadata: expect.objectContaining({ error: expect.any(String) }),
        })
      )
      useMessageErrors.getState().clearError('a1')
    })
  })

  it('takes a phone’s message once the history is read, not before', async () => {
    let read = (_: unknown[]) => {}
    const messages = hub.messages
    hub.messages = () => ({ fetchMessages: () => new Promise((r) => (read = r)) })
    onTestFinished(() => {
      hub.messages = messages
    })
    renderComponent()
    expect(composerFor('chat', 'thread-1')).toBeNull()
    expect(chatActionsFor('thread-1')).toBeNull()
    await act(async () => read([]))
    expect(composerFor('chat', 'thread-1')).not.toBeNull()
    expect(chatActionsFor('thread-1')).not.toBeNull()
  })

  // Sent at once, it reached the model without the history, and the chat then
  // counted as read because it held that one message.
  it('sends what is queued once the history is read, not before', async () => {
    let read = (_: unknown[]) => {}
    const messages = hub.messages
    const queue = h.messageQueueState
    const { takeSteering, dequeueReady } = queue
    hub.messages = () => ({ fetchMessages: () => new Promise((r) => (read = r)) })
    queue.takeSteering = () => []
    queue.dequeueReady = vi.fn().mockReturnValueOnce({ id: 'q1', text: 'a guest asks' })
    onTestFinished(() => {
      hub.messages = messages
      Object.assign(queue, { takeSteering, dequeueReady })
    })
    renderComponent()
    await act(async () => {})
    expect(h.mockSendMessage).not.toHaveBeenCalled()
    await act(async () => read([]))
    await waitFor(() =>
      expect(h.mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ parts: [{ type: 'text', text: 'a guest asks' }] })
      )
    )
  })
})
