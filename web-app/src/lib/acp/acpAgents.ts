/**
 * External agents (Claude Code, OpenCode, any program that speaks the Agent
 * Client Protocol) stand in for models: each one is a model of the built-in
 * `acp` provider, so chat binding, run pinning and the pickers treat it like
 * any other model. The agent to launch is in `model.acp`.
 */
import { useModelProvider } from '@/hooks/useModelProvider'

export const ACP_PROVIDER = 'acp'

export const isAcpProvider = (provider: string | null | undefined): boolean =>
  provider === ACP_PROVIDER

/** An agent as the settings form edits it. */
export type AcpAgentDraft = {
  id: string
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
  cwd?: string
  flintTools?: boolean
  model?: string
}

/** What the agent reported about its session (`acp_probe` / a prompt). */
export type AcpReport = {
  agentName?: string | null
  model?: string | null
  effort?: string | null
  /** The models the agent offers (`acp_probe` only). */
  models?: AcpModelChoice[]
  /** Why the set model could not be selected (`acp_probe` only). */
  modelNotice?: string | null
}

/**
 * The picker label: the agent, then its model and effort when the agent
 * reports them -- "Claude Code · Sonnet · high".
 */
export function acpAgentLabel(name: string, spec?: AcpAgentSpec): string {
  return [name, spec?.reportedModel, spec?.reportedEffort]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' · ')
}

/** Split a typed argument line into arguments; quotes group words. */
export function parseArgs(line: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/** The argument list as one editable line. */
export function formatArgs(args: string[]): string {
  return args.map((a) => (/\s/.test(a) || a === '' ? `"${a}"` : a)).join(' ')
}

/** `NAME=value` lines as env entries; blank and malformed lines are dropped. */
export function parseEnv(text: string): Array<{ name: string; value: string }> {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => {
      const at = line.indexOf('=')
      return { name: line.slice(0, at).trim(), value: line.slice(at + 1) }
    })
    .filter((e) => e.name.length > 0)
}

export function formatEnv(env: Array<{ name: string; value: string }>): string {
  return env.map((e) => `${e.name}=${e.value}`).join('\n')
}

/** A model id for a new agent: its name in slug form, unique among `taken`. */
export function agentIdFor(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent'
  let id = base
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`
  return id
}

export function modelFromDraft(draft: AcpAgentDraft, previous?: Model): Model {
  const acp: AcpAgentSpec = {
    ...(previous?.acp ?? {}),
    command: draft.command.trim(),
    args: draft.args,
    env: draft.env,
    cwd: draft.cwd?.trim() || undefined,
    flintTools: draft.flintTools || undefined,
    model: draft.model?.trim() || undefined,
  }
  return {
    ...(previous ?? {}),
    id: draft.id,
    name: draft.name.trim(),
    displayName: acpAgentLabel(draft.name.trim(), acp),
    capabilities: ['tools'],
    acp,
  }
}

export function draftFromModel(model: Model): AcpAgentDraft {
  return {
    id: model.id,
    name: model.name ?? model.id,
    command: model.acp?.command ?? '',
    args: model.acp?.args ?? [],
    env: model.acp?.env ?? [],
    cwd: model.acp?.cwd,
    flintTools: model.acp?.flintTools,
    model: model.acp?.model,
  }
}

function acpProvider(models: Model[]): ModelProvider {
  return {
    provider: ACP_PROVIDER,
    active: true,
    persist: true,
    settings: [],
    models,
  }
}

/** The registered agents. */
export function acpAgents(): Model[] {
  return (
    useModelProvider.getState().getProviderByName(ACP_PROVIDER)?.models ?? []
  )
}

/** Add or replace an agent (by id). */
export function saveAcpAgent(model: Model): void {
  const state = useModelProvider.getState()
  const existing = state.getProviderByName(ACP_PROVIDER)
  if (!existing) {
    state.addProvider(acpProvider([model]))
    return
  }
  const models = existing.models.some((m) => m.id === model.id)
    ? existing.models.map((m) => (m.id === model.id ? model : m))
    : [...existing.models, model]
  state.updateProvider(ACP_PROVIDER, { models, active: true })
}

export function deleteAcpAgent(id: string): void {
  const state = useModelProvider.getState()
  const existing = state.getProviderByName(ACP_PROVIDER)
  if (!existing) return
  state.updateProvider(ACP_PROVIDER, {
    models: existing.models.filter((m) => m.id !== id),
  })
}

/**
 * Keep what the agent reported (its name, model and effort) on the agent, so
 * the picker shows "Claude Code · Sonnet · high". A report with nothing new
 * changes nothing.
 */
export function rememberAcpReport(id: string, report: AcpReport): void {
  const model = acpAgents().find((m) => m.id === id)
  if (!model?.acp) return
  const acp: AcpAgentSpec = {
    ...model.acp,
    reportedName: report.agentName ?? model.acp.reportedName,
    reportedModel: report.model ?? model.acp.reportedModel,
    reportedEffort: report.effort ?? model.acp.reportedEffort,
    availableModels: report.models?.length
      ? report.models
      : model.acp.availableModels,
  }
  const displayName = acpAgentLabel(model.name ?? model.id, acp)
  if (
    displayName === model.displayName &&
    acp.reportedName === model.acp.reportedName &&
    acp.availableModels === model.acp.availableModels
  )
    return
  saveAcpAgent({ ...model, acp, displayName })
}
