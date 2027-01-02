import type { ToolImage } from '@/lib/toolOutputImages'
import i18n from '@/i18n'
import type { ApprovalSource } from '@janhq/tauri-plugin-agent-tools-api'
import {
  approvalSourceFor,
  setSecretWriteProbe,
  useToolApprovalRequests,
} from '@/hooks/useToolApprovalRequests'
import type {
  ChangeActorInput,
  ToolResources,
} from '@janhq/tauri-plugin-agent-tools-api'
import {
  advertisedToolSchemas,
  checkWriteSecrets,
  executeTool,
  executeToolStreaming,
  executeToolUnsandboxedRetry,
  executeToolUnsandboxedWithdraw,
  firePostToolBatch,
  previewChange,
  sandboxStatus,
  secretsRedact,
  sandboxToolchains,
  threadWorkspaceDelete,
  threadWorkspaceSweep,
  type ComponentReport,
  type OmittedTool,
  type SandboxStatus,
  type ToolchainReport,
  type ToolSchema,
  type WorkspaceScope,
} from '@janhq/tauri-plugin-agent-tools-api'
import { Channel } from '@tauri-apps/api/core'
import { invokeCommand } from '@/lib/backend'
import { getServiceHub } from '@/hooks/useServiceHub'
import {
  SECRET_WRITE_STOPPED,
  secretWriteDenied,
  secretWriteReason,
  secretWriteUnattended,
} from '@/lib/secretWrite'

type AdvertisedTools = Awaited<ReturnType<typeof advertisedToolSchemas>>
import { useAgentToolsConfig } from '@/hooks/useAgentToolsConfig'
import { useChatShell } from '@/hooks/useChatShell'
import { useToolApproval } from '@/hooks/useToolApproval'
import { errorText } from '@/lib/errorText'
import { GIT_READ_TOOL_NAME, recordChildSchemas } from '@/lib/gitRead'
import { SESSION_MESSAGING_TOOL_NAMES } from '@/lib/sessionMessagingTools'
import { runAccessRequest } from '@/lib/accessRequests'
import { listPluginsForModel } from '@/lib/pluginInventory'
import { runOpenInBrowser } from '@/lib/browserOpen'
import { IMAGE_TOOL_NAMES, isImageTool, runImageTool } from '@/lib/chatImageTools'
import {
  STUDIO_TOOL_NAMES,
  describeStudioCall,
  isStudioTool,
  runStudioTool,
  studioInputError,
  studioPrecheck,
  studioReadFolders,
} from '@/lib/studio/agentStudio'
import { HOST_ASKED, hostCallNeedsAsking } from '@/lib/hostAsked'
import { similarToolCall } from '@/lib/similarToolCall'
import {
  putToolScreenshot,
  SCREENSHOT_RESULT_NOTE,
} from '@/lib/toolScreenshots'
import {
  BROWSER_TOOL_NAME,
  awaitBrowserTurn,
  browserAlwaysAsks,
  browserCallClass,
  browserOpenRefusal,
  browserInputForPrompt,
  closeBrowserSession,
  describeBrowserCall,
} from '@/lib/browserTool'
import {
  BROWSER_TOOL_NAMES,
  browserAgentSchemas,
  isBrowserTool,
  runBrowserAgentTool,
  type BrowserToolOptions,
} from '@/lib/browserAgent'

/**
 * The built-in agent tools the desktop can dispatch.
 *
 * `write` and `edit` are included: they can only touch the thread's ephemeral
 * sandbox, which is deleted with the conversation, so `execute_tool` allows them
 * without a prompt. Withholding them while `bash` can write the same files would
 * be a restriction a sibling tool trivially bypasses.
 *
 * `web_search`/`web_fetch` are also built-ins but are already advertised through
 * the websearch plugin (see `webSearchTool.ts`), so they are not duplicated here.
 */
/** The tool the "Shell commands" switch in Settings turns off. */
export const SHELL_TOOL_NAME = 'bash'

export const AGENT_TOOL_NAMES = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'write',
  'edit',
  'bash',
  'memory_list',
  'memory_read',
  'memory_write',
  'skill_list',
  'skill_read',
  'skill_write',
  // Renders a local .html/.svg with headless Chrome so the agent can see what
  // it built. Read capability: it writes nothing back.
  'screenshot',
  // Cross-session messaging (docs/SESSION_MESSAGING.md). Read capability, no
  // paths. Only meaningful for a Cowork session: the chat transport drops them.
  ...SESSION_MESSAGING_TOOL_NAMES,
  // Answered by the desktop, not the tool core: a prompt the user answers, and
  // Flint's own plugin state. See `executeAgentTool`.
  'request_access',
  'list_plugins',
  'open_in_browser',
  // Make, change and look at pictures with the image model loaded in Studio.
  // See `runImageTool`.
  ...IMAGE_TOOL_NAMES,
  // List, make and open Studio's pictures. See `lib/studio/agentStudio.ts`.
  ...STUDIO_TOOL_NAMES,
  // Read and drive the built-in browser pane. Answered by the desktop, and
  // gated there (domain prompt, action approval): see lib/browserAgent.ts.
  ...BROWSER_TOOL_NAMES,
  // The agent's interactive, confined browser (browser/session.rs). Looking
  // runs; acting is asked like a write; `open` and `evaluate` are asked every
  // time. See `approveBrowserTool`.
  'browser',
  // The host's git and gh, outside the sandbox (tools/git_tool.rs). Reads run
  // without asking; everything else is put to the user by the dispatcher
  // (see `gitApproval`), and a push or pull request every time.
  'git',
  // Its local reads and nothing else, for a read-only child (see `gitRead.ts`).
  // Never in the list an agent is offered: the backend reports it apart.
  GIT_READ_TOOL_NAME,
  // Read-only facts about an attached clone.
  'git_inspect',
  // The Windows Event Log, read by the host because the sandbox is refused.
  'windows_events',
  // Read-only host facts, loopback HTTP and Docker, which the sandbox cannot do.
  'host_query',
  'local_http',
  'docker',
  // Ends a process or changes a service. Asked about every time: see
  // `approveHostAction`.
  'host_action',
  // Gradle, Maven and .NET builds outside the sandbox. Asked about every time.
  'host_build',
  // The clipboard and opening a project file on screen. Asked about every time.
  'clipboard',
  'computer',
  'open_path',
  // A PowerShell script outside the sandbox. Asked about every time, script shown.
  'host_powershell',
  // winget (changes asked, looking free), a command in WSL or over SSH (asked every
  // time), and a desktop notification.
  'host_package',
  'host_wsl',
  'host_ssh',
  'notify_user',
])

// Keyed by what the answer depends on. One module-level list shared by chat
// and Cowork meant whichever surface asked first decided the tool set for every
// later caller -- a chat with no folder, say, fixing the list a Cowork session
// with a folder then received.
let schemaCache: ToolSchema[] | null = null
let schemaCacheKey = ''
let omittedCache: OmittedTool[] = []
let statusCache: Promise<SandboxStatus> | null = null

/**
 * The sandbox backend for this machine, fetched once. A failure is treated as
 * "no sandbox", which withholds `bash` rather than offering something that
 * cannot run.
 *
 * Kept alongside readiness rather than replaced by it: the system prompt needs
 * a synchronous answer to this one question, and `sandboxEnforces()` is that.
 */
export function getSandboxStatus(): Promise<SandboxStatus> {
  statusCache ??= sandboxStatus()
    .catch((e) => {
      console.warn('[agentTools] Failed to read sandbox status:', messageOf(e))
      // A transient startup failure must not hide the shell for the lifetime
      // of this renderer. Retry on the next tool discovery.
      statusCache = null
      return { backend: 'none', enforces: false }
    })
    .then((s) => {
      enforcesNow = s.enforces
      return s
    })
  return statusCache
}

let enforcesNow = false

/**
 * Which common toolchain programs the sandboxed shell can run, and which are
 * installed but cannot run there, for the prompt's `# Environment` block.
 * `null` when unknown (the backend only reports this for the Windows
 * sandbox, and a failure is treated the same): the block then says nothing
 * rather than guess. The backend caches the answer per app session and drops
 * it on a readiness retry, so asking once per run is cheap.
 */
export async function getSandboxToolchains(): Promise<ToolchainReport | null> {
  try {
    return (await sandboxToolchains()) ?? null
  } catch (e) {
    console.warn(
      '[agentTools] Failed to probe sandbox toolchains:',
      messageOf(e)
    )
    return null
  }
}

/**
 * `advertised_tool_schemas` with its `scope` argument.
 *
 * The generated guest binding predates `scope`, so a scoped request goes to the
 * plugin command directly; an unscoped one keeps using the binding, which is
 * exactly the backend's `thread` default.
 */
function advertisedFor(
  projectRoot: string | undefined,
  reported: ComponentReport[] | undefined,
  scope: WorkspaceScope | undefined
): Promise<AdvertisedTools> {
  if (!scope) return advertisedToolSchemas(projectRoot, reported)
  return invokeCommand<AdvertisedTools>('plugin:agent-tools|advertised_tool_schemas', {
    projectRoot,
    reported,
    scope,
  })
}

/**
 * Re-probe the environment, dropping every cache.
 *
 * Installing a sandbox backend, fixing a permission or attaching a folder
 * cannot take effect otherwise: the caches are module-level, and leaving
 * `schemaCache` behind would keep a tool withheld after the thing that withheld
 * it was fixed. Readiness changes must reach the next dispatch without a
 * restart, and this is how.
 */
export function refreshSandboxStatus(): Promise<SandboxStatus> {
  statusCache = null
  schemaCache = null
  omittedCache = []
  return getSandboxStatus()
}

/**
 * Synchronous view of the sandbox, for building the system prompt. `false` until
 * the probe resolves, which is safe: the prompt is assembled after
 * `getAgentToolSchemas`, so by then the answer is known.
 */
export function sandboxEnforces(): boolean {
  return enforcesNow
}

/**
 * Which tools were held back last time the list was built, and why.
 *
 * Recorded rather than discarded because a tool that silently disappears is
 * indistinguishable from a bug. This is what the activity log and the
 * Environment readiness card render, and what "what the model received" reports
 * as the reason a tool is not in the payload.
 */
export function omittedAgentTools(): OmittedTool[] {
  return omittedCache
}

/**
 * The schemas this environment can actually run.
 *
 * The single production decision about what a model is offered. Rust's
 * `schema.rs` is still the only source of the schemas themselves; what changed
 * is that the subset is chosen by capability rather than by one sandbox
 * boolean, so a machine with no shell keeps its filesystem tools and a machine
 * whose only shell is `cmd` keeps `bash` (a POSIX-only command is refused per
 * call, where the construct can be named, rather than reinterpreted).
 *
 * `reported` carries the components only the renderer's stores can answer for.
 * A failure to reach the backend withholds nothing beyond what the environment
 * already withholds: the previous list is kept if there is one, since an empty
 * tool set would silently turn an agent into a chatbot.
 */
export async function getAgentToolSchemas(
  projectRoot?: string,
  reported?: ComponentReport[],
  /**
   * Which surface is asking. `'session'` (Cowork) is the only scope the
   * backend offers the session-messaging tools to; omitted means `'thread'`.
   */
  scope?: WorkspaceScope
): Promise<ToolSchema[]> {
  const key = JSON.stringify([
    projectRoot ?? '',
    (reported ?? []).map((r) => `${r.component}:${r.state}`),
    scope ?? 'thread',
    useAgentToolsConfig.getState().browserAgentEnabled,
    useAgentToolsConfig.getState().shellEnabled,
  ])
  if (schemaCache && schemaCacheKey === key && statusCache) return schemaCache
  const [advertised] = await Promise.all([
    advertisedFor(projectRoot, reported, scope).catch((e) => {
      console.warn('[agentTools] Failed to read readiness:', messageOf(e))
      return null
    }),
    getSandboxStatus(),
  ])
  if (!advertised) {
    // Keep the last list only for the same surface: a thread's list handed to
    // a Cowork run would silently drop the session-messaging tools.
    try {
      const [cachedRoot, , cachedScope, cachedBrowser, cachedShell] = JSON.parse(
        schemaCacheKey
      ) as [string, unknown, string, boolean, boolean]
      // The key also holds the folder and the shell/browser toggles: another
      // folder's list, or one built under a flipped toggle, is not reusable.
      if (
        cachedScope === (scope ?? 'thread') &&
        cachedRoot === (projectRoot ?? '') &&
        cachedBrowser === useAgentToolsConfig.getState().browserAgentEnabled &&
        cachedShell === useAgentToolsConfig.getState().shellEnabled
      )
        return schemaCache ?? []
    } catch {
      // No usable key: fall through to an empty list.
    }
    return []
  }
  const shellOn = useAgentToolsConfig.getState().shellEnabled
  const builtin = advertised.schemas.filter(
    (s) =>
      AGENT_TOOL_NAMES.has(s.function.name) &&
      (shellOn || s.function.name !== SHELL_TOOL_NAME)
  )
  // The browser tools are the desktop's own: Rust's list does not carry them.
  schemaCache = useAgentToolsConfig.getState().browserAgentEnabled
    ? [...builtin, ...(browserAgentSchemas() as unknown as ToolSchema[])]
    : builtin
  schemaCacheKey = key
  recordChildSchemas(advertised.childSchemas)
  omittedCache = advertised.omitted.filter((o) => AGENT_TOOL_NAMES.has(o.name))
  return schemaCache
}

/**
 * The schemas already read for this folder, or null when none have been.
 *
 * Never asks the backend: the session details use it to measure the tool set
 * before a run without probing readiness. A miss is reported as a miss, and
 * the caller says that part is measured when the first run starts.
 */
export function peekAgentToolSchemas(
  projectRoot: string | undefined,
  scope?: WorkspaceScope
): ToolSchema[] | null {
  if (!schemaCache) return null
  try {
    const [root, , cachedScope] = JSON.parse(schemaCacheKey) as [
      string,
      unknown,
      string,
    ]
    if (root !== (projectRoot ?? '') || cachedScope !== (scope ?? 'thread')) {
      return null
    }
  } catch {
    return null
  }
  return schemaCache
}

type AgentToolResult = {
  content?: unknown
  error?: string
  /** Unified diff from `write`/`edit`. Display-only; never sent to the model. */
  diff?: string
  /** What the call's command used (AH-174), failed or not. */
  resources?: ToolResources
  /**
   * Set when a `bash` call failed only because Windows' null device refuses
   * sandboxed programs: the id `retryAgentToolUnsandboxed` redeems, once the
   * user approves, to run the same call outside the sandbox.
   */
  unsandboxedRetry?: string
  /** Images the tool returned for a vision model to see (a `read` of one). */
  images?: ToolImage[]
}

/** Shared so a rejected Tauri command never renders as `[object Object]`. */
const messageOf = errorText

/** The longest model-requested wait for a bash call before it must finish. */
export const MAX_BASH_TIMEOUT_SECS = 120

/**
 * Defense in depth behind the JSON Schema. Some providers have emitted calls
 * that violate numeric schema bounds, and waiting on Rust to discover that
 * would recreate the exact long-running loop this guard is meant to prevent.
 */
export function agentToolInputError(
  toolName: string,
  input: unknown
): string | null {
  if (isStudioTool(toolName)) return studioInputError(toolName, input)
  if (
    toolName !== 'bash' ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input)
  ) {
    return null
  }
  const timeout = (input as Record<string, unknown>).timeout
  if (
    typeof timeout !== 'number' ||
    !Number.isFinite(timeout) ||
    timeout <= MAX_BASH_TIMEOUT_SECS
  ) {
    return null
  }
  return (
    `bash timeout ${timeout}s exceeds the ${MAX_BASH_TIMEOUT_SECS}s foreground limit. ` +
    `Use timeout <= ${MAX_BASH_TIMEOUT_SECS}, or set background: true and omit ` +
    'timeout for longer work. Do not retry with a larger timeout.'
  )
}

/**
 * Ask the user about a `browser` call that needs it, before the backend runs
 * it. `null` when it may proceed, otherwise what to tell the model.
 *
 * Looking at a page the run already opened never asks. Acting asks like a
 * write (a grant or an approving mode covers it). `open` and `evaluate` ask
 * every time: the model chooses which service on this machine the browser
 * reaches, and a script can do what no single click can. Nobody to ask (an
 * unattended run) means those two are refused and acting is allowed, as
 * writes are in that mode.
 */
export async function approveBrowserTool(
  input: unknown,
  threadId: string,
  options: AgentToolOptions
): Promise<string | null> {
  const cls = browserCallClass(input)
  if (cls === 'read') return null
  // A page the backend would refuse is refused here, before anyone is asked.
  const refusal = browserOpenRefusal(input)
  if (refusal) return refusal
  const alwaysAsk =
    browserAlwaysAsks(cls) ||
    useToolApproval.getState().permissionModeFor(threadId) === 'auto-approve'
  if (
    options.unattended &&
    useToolApproval.getState().permissionModeFor(threadId) !== 'bypass'
  ) {
    return alwaysAsk
      ? `browser ${cls} was not run: it must be approved by the user every time, and nobody is available to ask. Ask the user to open the page, or to run this in a mode that asks.`
      : null
  }
  const what = await describeBrowserCall(input, threadId)
  const context = `Agent browser (a separate, temporary browser limited to pages on this machine): ${what}`
  const shown = browserInputForPrompt(input)
  const ok = options.approve
    ? await options.approve({ context, alwaysAsk, input: shown })
    : await useToolApprovalRequests
        .getState()
        .requestApproval(
          options.callId ?? '',
          BROWSER_TOOL_NAME,
          options.approvalThreadId ?? threadId,
          undefined,
          {
            input: shown,
            alwaysAsk,
            taskContext: context,
            signal: options.signal,
            origin: options.origin,
            destructiveChecked: true,
            autoApproveStreak: alwaysAsk ? undefined : threadId,
          }
        )
  return ok ? null : 'The user declined this browser action.'
}

/**
 * Put a `write`/`edit` the credential scan would stop to the user, before the
 * backend runs it. Returns what to tell the model when it must not run, or the
 * source to record when it may.
 *
 * The scan used to refuse after the fact, leaving the user only Bypass or a
 * reworded call. Now the call becomes a card -- the file, the line, the rule, a
 * masked snippet -- with "Write anyway" for this one write. It is asked every
 * time (no "always", no grant, no saved rule) and never answered by a mode that
 * only allows writes. Bypass answers it, as it answers every other question a
 * person could; a run with nobody to ask refuses and says how to allow it. What
 * the user was never asked about stays refused by the backend: a protected
 * secret file, a deny rule, a path outside the workspace.
 */
export async function approveSecretWrite(
  toolName: string,
  input: unknown,
  threadId: string,
  dataFolder: string,
  options: AgentToolOptions
): Promise<{ refusal?: string; source?: ApprovalSource }> {
  if (toolName !== 'write' && toolName !== 'edit') return {}
  // A person saving their own edit is the one the question would go to.
  if (options.actor?.id === 'user') return {}
  const args =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  let findings: Awaited<ReturnType<typeof checkWriteSecrets>>
  try {
    findings = await checkWriteSecrets(dataFolder, threadId, toolName, args, {
      writeGrant: options.writeGrant ?? undefined,
      scope: options.scope ?? ('thread' as WorkspaceScope),
    })
  } catch {
    // Nothing is lost by not asking: the backend scans again when it runs and
    // refuses what it finds, so a check that cannot run never lets one through.
    return {}
  }
  if (findings.length === 0) return {}

  const mode = useToolApproval.getState().permissionModeFor(threadId)
  if (options.approvalSource === 'bypass' || mode === 'bypass') {
    return { source: 'bypass' }
  }
  if (options.unattended) return { refusal: secretWriteUnattended(findings) }

  const callId = options.callId ?? `${toolName}-${Date.now()}`
  const store = useToolApprovalRequests.getState()
  // The call's own card already showed these lines and the person allowed
  // it: one question, not two.
  if (options.callId && store.takeSecretAck(options.callId, findings)) {
    return { source: 'secret' }
  }
  const preview = await previewAgentChange(toolName, input, threadId, {
    scope: options.scope,
    writeGrant: options.writeGrant,
  })
  const masked = await maskSecretsForCard(input, preview)
  const approved = await store.requestApproval(
    callId,
    toolName,
    options.approvalThreadId ?? threadId,
    undefined,
    {
      input,
      shownInput: masked.input,
      alwaysAsk: true,
      secret: findings,
      taskContext: secretWriteReason(findings),
      ...(masked.preview !== undefined ? { preview: masked.preview } : {}),
      signal: options.signal,
      origin: options.origin,
      destructiveChecked: true,
    }
  )
  if (approved) return { source: 'secret' }
  const state = useToolApprovalRequests.getState()
  if (state.takeRefusal(callId) === 'cancelled') {
    return { refusal: SECRET_WRITE_STOPPED }
  }
  return {
    refusal: secretWriteDenied(findings, state.takeRefusalReason(callId)),
  }
}

/**
 * A write's arguments and diff as its card shows them: every string passed
 * through the backend's credential redactor, so a flagged value reads as
 * `[redacted]` while the rest of the line stays readable. A redactor that
 * cannot run hides the text rather than show it.
 */
export async function maskSecretsForCard(
  input: unknown,
  preview: string | undefined
): Promise<{ input: unknown; preview?: string }> {
  const mask = async (text: string): Promise<string> => {
    try {
      return await secretsRedact(text)
    } catch {
      return '[hidden: could not be checked for secrets]'
    }
  }
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === 'string') return mask(v)
    if (Array.isArray(v)) return Promise.all(v.map(walk))
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) out[k] = await walk(x)
      return out
    }
    return v
  }
  return {
    input: await walk(input),
    ...(preview !== undefined ? { preview: await mask(preview) } : {}),
  }
}

// The ordinary card for a `write`/`edit` asks about a flagged line itself,
// so the person answers once, with the value masked. Registered, not called
// from the store, so the store does not import the tool layer.
function registerSecretWriteProbe(): void {
  setSecretWriteProbe(secretWriteProbe)
}

async function secretWriteProbe(
  toolName: string,
  input: unknown,
  threadId: string,
  preview: string | undefined
) {
  const dataFolder = await getServiceHub().app().getJanDataFolder()
  if (!dataFolder) return null
  const args =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  const findings = await checkWriteSecrets(dataFolder, threadId, toolName, args)
  if (findings.length === 0) return { findings, shownInput: input }
  const diff = preview ?? (await previewAgentChange(toolName, input, threadId))
  const masked = await maskSecretsForCard(input, diff)
  return { findings, shownInput: masked.input, preview: masked.preview }
}

try {
  registerSecretWriteProbe()
} catch {
  // A partial stand-in for the store (a test double) has no registry: the
  // write still asks on its own card, as before.
}

const HOST_ACTION_NAME = 'host_action'
const HOST_BUILD_NAME = 'host_build'
/** Host calls ask unless an explicit action-scoped grant covers them. */
/** What the question says it is about, by tool (a `tools:hostApproval.context` key). */
const HOST_CONTEXT: Record<string, string> = {
  [HOST_BUILD_NAME]: 'build',
  host_powershell: 'powershell',
  host_package: 'package',
  host_wsl: 'wsl',
  host_ssh: 'ssh',
  clipboard: 'clipboard',
  computer: 'computer',
  open_path: 'openPath',
  studio_generate_image: 'studioGenerate',
  studio_open_in_editor: 'studioOpen',
  skill_write: 'skillWrite',
  memory_write: 'memoryWrite',
}

/** A host approval line in the person's language (shown to them, not the model). */
const hostText = (key: string, values?: Record<string, unknown>) =>
  i18n.t(`tools:hostApproval.${key}`, values)

/** One row of a `host_query` answer, or none. */
async function hostQueryRows(
  args: Record<string, unknown>,
  threadId: string
): Promise<Record<string, unknown>[]> {
  try {
    const r = await executeAgentTool('host_query', args, threadId)
    const parsed = typeof r.content === 'string' ? JSON.parse(r.content) : null
    return Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
  } catch {
    return []
  }
}

/** What a `host_action` call will do, with the target's own details looked up. */
export async function describeHostAction(
  input: unknown,
  threadId: string,
  toolName: string = HOST_ACTION_NAME
): Promise<string> {
  const a = (input && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >
  if (toolName === 'computer') {
    // Linux has its own wording (X11 root, Wayland clipboard); Windows and
    // macOS do not mention either.
    const linux =
      typeof navigator !== 'undefined' &&
      /linux/i.test(navigator.userAgent) &&
      !/android/i.test(navigator.userAgent)
    const target = hostText('computer.target', { x: String(a.x), y: String(a.y) })
    const os = linux ? 'Linux' : ''
    if (a.action === 'screenshot') return hostText(`computer.screenshot${os}`)
    if (a.action === 'type') {
      const kind = a.replace === true ? 'replace' : 'type'
      return hostText(`computer.${kind}${os}`, { target, text: String(a.text ?? '') })
    }
    if (a.action === 'key') {
      return hostText('computer.key', { target, keys: Array.isArray(a.keys) ? a.keys.join(' + ') : '' })
    }
    if (a.action === 'scroll') return hostText('computer.scroll', { target, amount: String(a.amount) })
    if (a.action === 'move') return hostText('computer.move', { target })
    return hostText(a.count === 2 ? 'computer.doubleClick' : 'computer.click', {
      target,
      button: String(a.button ?? 'left'),
    })
  }
  if (isStudioTool(toolName)) return describeStudioCall(toolName, input)
  if (toolName === 'clipboard') {
    if (a.action === 'write') {
      const text = String(a.text ?? '')
      return hostText('clipboard.write', { count: [...text].length, text })
    }
    return hostText('clipboard.read')
  }
  if (toolName === 'host_package') {
    const verb = String(a.action ?? '')
    const label = verb ? verb[0].toUpperCase() + verb.slice(1) : hostText('change')
    return hostText('package', { verb: label, id: String(a.id ?? '') })
  }
  if (toolName === 'host_wsl' || toolName === 'host_ssh') {
    const command = String(a.command ?? '')
    if (toolName === 'host_ssh') {
      const host = String(a.host ?? '')
      return a.port
        ? hostText('sshPort', { host, port: String(a.port), command })
        : hostText('ssh', { host, command })
    }
    const distro = typeof a.distro === 'string' && a.distro ? a.distro : hostText('defaultDistro')
    return hostText('wsl', { distro, command })
  }
  if (toolName === 'host_powershell') {
    const script = String(a.script ?? '')
    const where =
      typeof a.cwd === 'string' && a.cwd ? a.cwd : hostText('projectFolder')
    return hostText('powershell', { where, script })
  }
  if (toolName === 'skill_write' || toolName === 'memory_write') {
    return `${String(a.name ?? '')}
${String(a.content ?? '')}`
  }
  if (toolName === 'open_path') {
    return hostText(a.reveal === true ? 'reveal' : 'open', { path: String(a.path) })
  }
  if (typeof a.program === 'string') {
    const words = Array.isArray(a.args) ? a.args.map(String) : []
    const command = [a.program, ...words]
      .map((w) => (/\s/.test(w) ? `"${w}"` : w))
      .join(' ')
    const where =
      typeof a.cwd === 'string' && a.cwd ? a.cwd : hostText('projectFolder')
    return hostText('build', { command, where })
  }
  if (a.action === 'kill_process') {
    const row = (
      await hostQueryRows({ query: 'processes', pid: a.pid }, threadId)
    )[0]
    const who = row
      ? `${String(row.ProcessName)}${row.Path ? ` (${String(row.Path)})` : ''}`
      : hostText('noProcess')
    return hostText('kill', { pid: String(a.pid), who })
  }
  const name = String(a.name ?? '')
  const verb = String(a.action ?? '').replace('_service', '')
  const row = (await hostQueryRows({ query: 'services', name }, threadId)).find(
    (r) => String(r.Name).toLowerCase() === name.toLowerCase()
  )
  const label = verb ? verb[0].toUpperCase() + verb.slice(1) : hostText('change')
  return row
    ? hostText('serviceDetail', {
        verb: label,
        name,
        display: String(row.DisplayName),
        status: String(row.Status),
      })
    : hostText('service', { verb: label, name })
}

/**
 * Ask the user about a `host_action` call, before the backend runs it. `null`
 * when they approved, otherwise what to tell the model.
 *
 * The prompt names the exact target (a process with its name and path), looked
 * up just before asking. Recognized actions may use an explicit scoped grant.
 * An unattended run without such a grant is refused.
 */
export async function approveHostAction(
  input: unknown,
  threadId: string,
  options: AgentToolOptions,
  toolName: string = HOST_ACTION_NAME
): Promise<string | null> {
  if (options.approvalSource === 'bypass') return null
  const similar = similarToolCall(toolName, input)
  const approval = useToolApproval.getState()
  if (
    options.unattended &&
    approval.permissionModeFor(threadId) !== 'bypass' &&
    (!similar ||
      (!approval.isSimilarCallApproved(similar.key) &&
        !approval.isToolApproved(threadId, similar.key)))
  ) {
    return `${toolName} was not run: the user must approve it every time, and nobody is available to ask. Tell the user what you wanted to do.`
  }
  const what = await describeHostAction(input, threadId, toolName)
  // A Studio call's title already says what it is: its line is the details.
  const context = isStudioTool(toolName)
    ? what
    : hostText('line', {
        context: hostText(`context.${HOST_CONTEXT[toolName] ?? 'default'}`),
        what,
      })
  const ok = options.approve
    ? await options.approve({ context, alwaysAsk: true, input })
    : await useToolApprovalRequests
        .getState()
        .requestApproval(options.callId ?? '', toolName, options.approvalThreadId ?? threadId, undefined, {
          input,
          alwaysAsk: true,
          taskContext: context,
          signal: options.signal,
          origin: options.origin,
          destructiveChecked: true,
        })
  return ok ? null : 'The user declined this action.'
}

/**
 * The backend's refusal of a call it asks about every time (`PromptKind::Ask`)
 * that reached it without a person's answer. Other prompts it cannot satisfy
 * (an escape, a secret) have their own wording and their own route.
 */
export const isBackendAsk = (text: unknown): boolean =>
  typeof text === 'string' &&
  /needs user approval \(Ask\) and is not available yet/.test(text)

/** What such a question is about where the tool says it, instead of all it could be. */
const BACKEND_ASK_CONTEXT: Record<string, string> = {
  host_query: 'askHostQuery',
  local_http: 'askLocalHttp',
}

/**
 * Ask the person about a call the backend refused with an `Ask`, the way a
 * host action is asked: every time, with no "always allow". Returns the
 * options to send the call again with (the person's answer recorded as
 * `prompted`), or what to tell the model.
 */
export async function askAfterBackendAsk(
  toolName: string,
  input: unknown,
  threadId: string,
  options: AgentToolOptions
): Promise<{ options: AgentToolOptions } | { refusal: string }> {
  if (options.unattended) {
    return {
      refusal: `${toolName} was not run: this call needs the user's approval every time, and nobody is available to ask. Tell the user what you wanted to run.`,
    }
  }
  // The id the question is asked under is the id the backend is told.
  const callId = options.callId ?? `${toolName}-${Date.now()}`
  const context = hostText(`context.${BACKEND_ASK_CONTEXT[toolName] ?? 'askEveryTime'}`)
  const ok = options.approve
    ? await options.approve({ context, alwaysAsk: true, input })
    : await useToolApprovalRequests
        .getState()
        .requestApproval(callId, toolName, options.approvalThreadId ?? threadId, undefined, {
          input,
          alwaysAsk: true,
          taskContext: context,
          signal: options.signal,
          origin: options.origin,
          destructiveChecked: true,
        })
  if (!ok) return { refusal: 'The user declined this call.' }
  return { options: { ...options, callId, approvalSource: 'prompted' } }
}

/**
 * Execute one built-in agent tool.
 *
 * The filesystem tools are confined to this thread's own sandbox, so scratch
 * files from one conversation are invisible to the next; memory and skill tools
 * reach the permanent store instead and persist. No project path is passed --
 * the desktop has no project picker yet, so the plugin uses the permanent store
 * in the Flint data folder.
 *
 * `bash` additionally runs under an OS sandbox, whose network access follows the
 * `bashNetworkEnabled` setting. It is read here, per call, rather than captured
 * once, so toggling it takes effect on the next command instead of the next
 * restart.
 */
/**
 * How a tool call should be run, by name rather than by position.
 *
 * The generated binding underneath is positional and several of its arguments
 * are optional strings — `WorkspaceScope` among them — so a value handed to the
 * wrong slot type-checks and is accepted in silence. That is not hypothetical:
 * the session scope once landed in the write-grant slot and Cowork sessions ran
 * under the thread sweep for a commit. Callers now name what they mean, and the
 * one place that still knows the order is the adapter below.
 */
export type AgentToolOptions = {
  /**
   * The conversation the approval prompts of this call belong to, when that is
   * not the id the call runs under. A room participant's calls run under
   * `roomId--participantId` (its own write grant), but the prompt must sit
   * under the room: the header chip names and opens it, and the room shows it.
   */
  approvalThreadId?: string
  /** Cowork's run mode determines the audit source for this call. */
  approvalSource?: ApprovalSource
  /**
   * A project folder to attach read-only. Rust validates it and refuses one
   * that overlaps the workspace or the Flint data folder, rather than silently
   * dropping it, so an unusable attachment surfaces as a tool error.
   */
  readOnlyProject?: string | null
  /**
   * The session's additional attached folders, each readable exactly like
   * `readOnlyProject` and validated the same way by Rust.
   */
  extraProjects?: readonly string[] | null
  /**
   * Which sandbox namespace `threadId` names. Load-bearing: a Cowork session id
   * is not a chat thread id, so running one under `'thread'` would put its files
   * where the thread sweep's keep-list can never mention them — and the sweep
   * would delete the only copy of the agent's work.
   */
  scope?: WorkspaceScope
  /**
   * An opaque grant authorizing this run to write to the attached folder.
   *
   * Never a path: the backend resolves the id against the session it was issued
   * to, so nothing a model emits can widen or redirect where a write lands.
   */
  writeGrant?: string | null
  /**
   * The run this call belongs to. Given, the backend journals the files a
   * `write` or `edit` changes against it, so the turn can be undone (AH-202).
   */
  undoRun?: string
  /**
   * The call's id. With `undoRun`, what its command uses is kept against the
   * run and returned with the result (AH-174).
   */
  callId?: string
  /**
   * Who is making the call (AH-110). Journaled with every file the call
   * changes, so a change can name the agent that made it after a restart. The
   * backend refuses an identity that is not an agent rather than attributing
   * the change to no one -- or to the wrong one.
   */
  actor?: ChangeActorInput
  /**
   * The asking run's signal. A `request_access` prompt still on screen when it
   * aborts is withdrawn, so a stopped run's question cannot be answered later.
   */
  signal?: AbortSignal
  /** Shown in a `request_access` prompt: which conversation or task is asking. */
  taskLabel?: string
  /**
   * Nobody is watching this run (Cowork's auto mode, a scheduled task). The
   * browser tools then never ask: a site is opened only if a saved rule or the
   * project's allowed domains already cover it.
   */
  unattended?: boolean
  /** Cowork's own question-asker, so browser actions are asked like its edits. */
  approve?: BrowserToolOptions['approve']
  /** For a browser call: when the model was asked for this step (ms). */
  chosenAt?: BrowserToolOptions['chosenAt']
  /** Shown in a `request_access` prompt when a subagent or child is asking. */
  origin?: string
  /**
   * Receives a `bash` command's output as it is produced, raw (ANSI colours
   * intact). Given, the call streams; the returned result is unchanged.
   */
  onOutput?: (text: string) => void
}

/**
 * Why a chat may not run this agent tool, or null when it may. The chat only
 * offers the agent tools while the setting is on (`list_plugins` excepted), but
 * a call can still arrive from a replayed history, so the dispatcher asks here
 * rather than trusting the tool list. Cowork has its own gate and does not.
 */
export function chatAgentToolRefusal(toolName: string): string | null {
  if (toolName === 'list_plugins') return null
  if (!AGENT_TOOL_NAMES.has(toolName)) return null
  // The composer's own Shell switch withholds the tool; a call that still
  // arrives (the model names it anyway) is answered, not run.
  if (toolName === SHELL_TOOL_NAME && !useChatShell.getState().shellEnabled) {
    return 'The shell is turned off for this chat, so this command was not run.'
  }
  if (useAgentToolsConfig.getState().agentToolsEnabled) return null
  return 'Agent tools are turned off in Settings > Agent tools, so this was not run.'
}

export async function executeAgentTool(
  toolName: string,
  input: unknown,
  threadId: string,
  options: AgentToolOptions = {}
): Promise<AgentToolResult> {
  try {
    const inputError = agentToolInputError(toolName, input)
    if (inputError) return { error: inputError }

    // Withheld from the model's tool list too; this catches a call that still
    // arrives (a stale list, a replayed history) so the switch is not a request.
    if (
      toolName === SHELL_TOOL_NAME &&
      !useAgentToolsConfig.getState().shellEnabled
    ) {
      return {
        error:
          'The shell is turned off in Settings > Agent tools, so this command was not run.',
      }
    }

    if (HOST_ASKED.has(toolName) && hostCallNeedsAsking(toolName, input)) {
      // A call that is going to be refused anyway (no model installed, no
      // editor set up, a size the model cannot make) is not put to the person.
      if (isStudioTool(toolName)) {
        const refusal = await studioPrecheck(toolName, input)
        if (refusal) return { error: refusal }
      }
      // The id the question is asked under is the id the backend is told, so
      // its guard can see that a person answered.
      const callId = options.callId ?? `${toolName}-${Date.now()}`
      options = { ...options, callId }
      const declined = await approveHostAction(
        input,
        threadId,
        options,
        toolName
      )
      if (declined) return { error: declined }
    }

    if (toolName === BROWSER_TOOL_NAME) {
      // The id the question is asked under is the id the backend is told, so
      // its audit and its guard can see the answer.
      const callId = options.callId ?? `${BROWSER_TOOL_NAME}-${Date.now()}`
      options = { ...options, callId }
      const instead = await awaitBrowserTurn(input, threadId, options.chosenAt)
      if (instead) return { content: instead }
      const declined = await approveBrowserTool(input, threadId, options)
      if (declined) return { error: declined }
    }

    if (isBrowserTool(toolName)) {
      // The built-in browser pane: prompts, policy and the page itself.
      const r = await runBrowserAgentTool(toolName, input, threadId, {
        callId: options.callId,
        chosenAt: options.chosenAt,
        signal: options.signal,
        runId: options.undoRun,
        projectRoot: options.readOnlyProject,
        unattended: options.unattended,
        origin: options.origin,
        taskLabel: options.taskLabel,
        approve: options.approve,
      })
      return 'error' in r ? { error: r.error } : { content: r.content }
    }

    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return { error: 'Flint data folder is unavailable' }
    // Answered here, where the user and Flint's plugin state are reachable.
    // Both return ordinary results: a denial is something the model acts on,
    // not an error it retries.
    if (toolName === 'request_access') {
      return {
        content: await runAccessRequest(input, threadId, {
          dataFolder,
          bypass: options.approvalSource === 'bypass',
          folders: options.readOnlyProject
            ? [options.readOnlyProject, ...(options.extraProjects ?? [])]
            : undefined,
          scope: options.scope,
          writeGrant: options.writeGrant,
          signal: options.signal,
          taskLabel: options.taskLabel,
          origin: options.origin,
          audit: {
            run: options.undoRun,
            call: options.callId,
            // The primary agent is recorded as `main`, as the backend's own
            // decision records spell it; a subagent by its actor id.
            agent:
              !options.actor || options.actor.id === 'agent'
                ? 'main'
                : options.actor.id,
            project: options.readOnlyProject ?? undefined,
          },
        }),
      }
    }
    if (toolName === 'open_in_browser') return runOpenInBrowser(input)
    if (isImageTool(toolName)) return runImageTool(toolName, input, threadId)
    if (isStudioTool(toolName)) {
      return runStudioTool(toolName, input, threadId, { signal: options.signal })
    }
    if (toolName === 'list_plugins') {
      return { content: await listPluginsForModel(options.readOnlyProject) }
    }
    if (toolName === 'write' || toolName === 'edit') {
      const gate = await approveSecretWrite(
        toolName,
        input,
        threadId,
        dataFolder,
        options
      )
      if (gate.refusal) return { error: gate.refusal }
      if (gate.source) options = { ...options, approvalSource: gate.source }
    }
    const args =
      input && typeof input === 'object'
        ? (input as Record<string, unknown>)
        : {}
    const run = (opts: AgentToolOptions) =>
      opts.onOutput && toolName === 'bash'
        ? runStreaming(dataFolder, threadId, toolName, args, opts)
        : executeTool(
            dataFolder,
            threadId,
            toolName,
            args,
            undefined,
            undefined,
            useAgentToolsConfig.getState().bashNetworkEnabled,
            // The only place argument order is known. Keep these adjacent to the
            // binding's parameter list so a change there is visible here.
            opts.readOnlyProject ?? undefined,
            opts.writeGrant ?? undefined,
            opts.scope ?? ('thread' as WorkspaceScope),
            opts.callId,
            opts.undoRun,
            opts.actor,
            extraProjectsOf(opts, threadId),
            approvalOf(opts)
          )
    let result: Awaited<ReturnType<typeof run>>
    try {
      result = await run(options)
    } catch (e) {
      // The backend asks about some calls every time, whatever the mode: a
      // recursive delete of a home folder, a write to a shell startup file, a
      // project `ask` rule. The chat cannot tell those from the arguments, so
      // the refusal, which comes as an error, is the question: put this exact
      // call to the person, and on a yes send it once more with that answer.
      // Before, the model was only told "not available yet" and had to ask in
      // prose (Discord report).
      if (!isBackendAsk(messageOf(e)) || approvalOf(options) === 'prompted') throw e
      const asked = await askAfterBackendAsk(toolName, input, threadId, options)
      if ('refusal' in asked) return { error: asked.refusal }
      options = asked.options
      result = await run(options)
    }
    const resources = result.resources ?? undefined
    // A browser screenshot is kept beside the transcript and the result says
    // so; the stored result stays text (see lib/toolScreenshots.ts).
    let content = result.content
    if (
      !result.isError &&
      toolName === BROWSER_TOOL_NAME &&
      options.callId &&
      result.images?.[0] &&
      putToolScreenshot(options.callId, result.images[0].dataUrl)
    ) {
      content = `${content}\n${SCREENSHOT_RESULT_NOTE}`
    }
    if (result.isError) {
      return {
        error: result.content,
        resources,
        ...(result.unsandboxedRetry
          ? { unsandboxedRetry: result.unsandboxedRetry }
          : {}),
      }
    }
    return {
      content,
      diff: result.diff ?? undefined,
      resources,
      ...(result.images?.length ? { images: result.images } : {}),
    }
  } catch (e) {
    return { error: messageOf(e) }
  }
}

/**
 * An assistant turn's tool calls all have results: let the project's
 * `post-tool-batch` hooks run. Observe-only and never awaited by the caller --
 * nothing here can delay the next request or change a tool result. Shared by
 * the chat, Cowork (`scope: 'session'`) and Rooms: each reports from the point
 * in its own loop where a turn's results are in.
 */
export function notifyToolBatch(
  threadId: string,
  toolNames: string[],
  scope: 'thread' | 'session' = 'thread',
  agent: 'main' | 'subagent' = 'main'
): void {
  if (toolNames.length === 0) return
  void (async () => {
    try {
      const dataFolder = await getServiceHub().app().getJanDataFolder()
      if (!dataFolder) return
      await firePostToolBatch(
        dataFolder,
        threadId,
        toolNames,
        useAgentToolsConfig.getState().bashNetworkEnabled,
        scope as WorkspaceScope,
        agent
      )
    } catch {
      // A hook problem is the backend's to log; the chat goes on.
    }
  })()
}

/**
 * Run a failed `bash` call again outside the sandbox. Only after the user
 * approved it: `retry` is the `unsandboxedRetry` id the failed call carried,
 * and it names that exact call.
 */
export async function retryAgentToolUnsandboxed(
  threadId: string,
  retry: string
): Promise<AgentToolResult & { ran: boolean }> {
  try {
    const result = await executeToolUnsandboxedRetry(threadId, retry)
    const resources = result.resources ?? undefined
    if (result.isError) return { error: result.content, resources, ran: true }
    return { content: result.content, resources, ran: true }
  } catch (e) {
    // Refused before anything ran: the offer was used, expired, or unknown.
    return { error: messageOf(e), ran: false }
  }
}

/** Drop an unsandboxed-retry offer the user declined. Never throws. */
export async function withdrawAgentToolUnsandboxed(
  threadId: string,
  retry: string
): Promise<void> {
  try {
    await executeToolUnsandboxedWithdraw(threadId, retry)
  } catch {
    // An offer that cannot be withdrawn expires on its own.
  }
}

/** Out-of-order output chunks held while waiting for a missing one. */
const MAX_EARLY_CHUNKS = 256

/**
 * `executeTool` over the streaming command, forwarding each output chunk to
 * `options.onOutput` in order. Same arguments, same result.
 */
async function runStreaming(
  dataFolder: string,
  threadId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: AgentToolOptions
) {
  const onOutput = options.onOutput
  const channel = new Channel<{ seq: number; text: string }>()
  let next = 0
  const early = new Map<number, string>()
  // Chunks carry a monotonic `seq`; deliver strictly in order.
  channel.onmessage = (chunk) => {
    early.set(chunk.seq, chunk.text)
    // A seq that never arrives must not hold every later chunk in memory:
    // past the cap, skip the gap and carry on from the oldest chunk held.
    if (early.size > MAX_EARLY_CHUNKS && !early.has(next)) {
      next = Math.min(...early.keys())
    }
    while (early.has(next)) {
      onOutput?.(early.get(next) as string)
      early.delete(next)
      next += 1
    }
  }
  return executeToolStreaming(dataFolder, threadId, toolName, args, channel, {
    allowNetwork: useAgentToolsConfig.getState().bashNetworkEnabled,
    readOnlyProject: options.readOnlyProject ?? undefined,
    writeGrant: options.writeGrant ?? undefined,
    scope: options.scope ?? ('thread' as WorkspaceScope),
    callId: options.callId,
    undoRun: options.undoRun,
    actor: options.actor,
    extraProjects: extraProjectsOf(options, threadId),
    approval: approvalOf(options),
  })
}

/**
 * Whether the user was asked before this call ran, for the backend's audit
 * record: an allowed edit used to be logged as an open "prompt:Write".
 */
const approvalOf = (options: AgentToolOptions): ApprovalSource | undefined =>
  options.approvalSource ?? (options.callId ? approvalSourceFor(options.callId) : undefined)

/**
 * The extra folders as the binding takes them: absent when there are none.
 * Besides the folders the user attached, a conversation that was handed
 * Studio's gallery paths (`studio_list_generations`, `studio_generate_image`)
 * gets that one gallery folder as one more read-only folder, so the file tools
 * can open the pictures it was told about. That is the only grant: the data
 * folder around it stays refused, and the folder is never writable.
 */
const extraProjectsOf = (
  options: AgentToolOptions,
  threadId?: string
): string[] | undefined => {
  const studio = threadId ? studioReadFolders(threadId) : []
  const all = [...(options.extraProjects ?? []), ...studio]
  return all.length > 0 ? [...new Set(all)] : undefined
}

/**
 * The diff a `write` or `edit` call would make, for its approval prompt
 * (AH-146). Computed by the backend against the same path resolution the call
 * would use, and only where it could write. `undefined` when there is none --
 * another tool, no change, a path it may not write, or a failure: a missing
 * preview never stops the prompt, it only leaves it without the diff.
 */
export async function previewAgentChange(
  toolName: string,
  input: unknown,
  threadId: string,
  options: Pick<AgentToolOptions, 'scope' | 'writeGrant'> = {}
): Promise<string | undefined> {
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return undefined
    const args =
      input && typeof input === 'object'
        ? (input as Record<string, unknown>)
        : {}
    const diff = await previewChange(dataFolder, threadId, toolName, args, {
      writeGrant: options.writeGrant ?? undefined,
      scope: options.scope ?? ('thread' as WorkspaceScope),
    })
    return diff ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Delete a thread's sandbox. Best-effort: a failure here leaves a directory
 * behind for the next startup sweep to collect, which is not worth surfacing
 * while the user is deleting a thread.
 */
export async function cleanupThreadWorkspace(threadId: string): Promise<void> {
  // The thread's agent browser goes with it.
  void closeBrowserSession(threadId)
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return
    await threadWorkspaceDelete(dataFolder, threadId)
  } catch (e) {
    console.warn(
      `[agentTools] Failed to delete workspace for thread ${threadId}:`,
      messageOf(e)
    )
  }
}

/**
 * Delete sandboxes left behind by threads that no longer exist, returning how
 * many were removed. Best-effort, same reasoning as above.
 */
export async function sweepThreadWorkspaces(
  liveThreadIds: string[]
): Promise<number> {
  try {
    const dataFolder = await getServiceHub().app().getJanDataFolder()
    if (!dataFolder) return 0
    return await threadWorkspaceSweep(dataFolder, liveThreadIds)
  } catch (e) {
    console.warn(
      '[agentTools] Failed to sweep thread workspaces:',
      messageOf(e)
    )
    return 0
  }
}
