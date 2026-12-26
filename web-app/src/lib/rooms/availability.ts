/**
 * Participant availability preflight and suspension
 * (docs/DISCUSSION_ROOMS.md, "Participants and availability").
 */
import { rt } from './text'
import { useModelProvider } from '@/hooks/useModelProvider'
import { isProviderUsable, providerNeedsCredential } from '@/lib/providerReadiness'
import { knownContextWindow } from '@/lib/knownContextWindow'
import { toolsRefused } from '@/lib/model/refusedTools'
import { FALLBACK_CONTEXT_WINDOW } from './context'
import type {
  Participant,
  ParticipantAvailability,
  ParticipantUnavailableReason,
  Room,
  RoomModelRef,
} from './types'
import { isAcpProvider } from '@/lib/acp/acpAgents'

export type ProviderLookup = (providerName: string) => ModelProvider | undefined

export const defaultProviderLookup: ProviderLookup = (name) =>
  useModelProvider.getState().getProviderByName(name)

/** Provider errors on this many consecutive turns suspend a participant. */
export const CONSECUTIVE_ERRORS_TO_SUSPEND = 2

/**
 * Reasons that persist until the user resumes/starts the room or edits the
 * participant (a failed local load is not retried every round).
 */
const STICKY_REASONS: ParticipantUnavailableReason[] = ['repeated-errors', 'load-failed']

export function resolveModel(
  ref: RoomModelRef | null | undefined,
  lookup: ProviderLookup
): { provider?: ModelProvider; model?: Model } {
  if (!ref) return {}
  const provider = lookup(ref.provider)
  const model = provider?.models?.find((m) => m.id === ref.id)
  return { provider, model }
}

/**
 * The window Flint actually knows for a model (the user's own setting, what the
 * provider or a server said, or the bundled table), or null when nobody does.
 */
export function knownWindowFor(ref: RoomModelRef, lookup: ProviderLookup): number | null {
  const { provider, model } = resolveModel(ref, lookup)
  if (!model) return null
  // An external agent keeps and compacts its own context, and after its first
  // turn is sent only what is new: the room does not trim or summarise for it.
  if (isAcpProvider(ref.provider)) return AGENT_CONTEXT_WINDOW
  try {
    return (
      knownContextWindow(
        model as unknown as Parameters<typeof knownContextWindow>[0],
        provider as unknown as Parameters<typeof knownContextWindow>[1]
      ) ?? null
    )
  } catch {
    return null
  }
}

/** The window a room plans with for an external agent (see `knownWindowFor`). */
export const AGENT_CONTEXT_WINDOW = 200_000

export function contextWindowFor(ref: RoomModelRef, lookup: ProviderLookup): number {
  return knownWindowFor(ref, lookup) ?? FALLBACK_CONTEXT_WINDOW
}

/** Whether the next turn on this model may have tools: also not where its server refuses them. */
export function modelSupportsTools(ref: RoomModelRef, lookup: ProviderLookup): boolean {
  const { model, provider } = resolveModel(ref, lookup)
  return (
    !!model?.capabilities?.includes('tools') &&
    !toolsRefused({ baseUrl: provider?.base_url, modelId: ref.id })
  )
}

/**
 * Tool support as three states, so "not loaded yet" is not mistaken for "no
 * tools". Forcing a participant to `none` on `unknown` (a provider whose model
 * list has not resolved) silently and permanently strips tool access the user
 * chose; only a resolved model that truly lacks the capability should.
 */
export function modelToolSupport(
  ref: RoomModelRef,
  lookup: ProviderLookup
): 'yes' | 'no' | 'unknown' {
  const { model } = resolveModel(ref, lookup)
  if (!model) return 'unknown'
  return model.capabilities?.includes('tools') ? 'yes' : 'no'
}

export type ModelProblem = { reason: ParticipantUnavailableReason; message: string }

/** Why a model cannot be used right now, or null. */
export function checkModel(
  ref: RoomModelRef | null | undefined,
  lookup: ProviderLookup,
  opts: { minimumTokens?: number; contextWindow?: number } = {}
): ModelProblem | null {
  if (!ref) return { reason: 'model-missing', message: rt('modelNone') }
  const provider = lookup(ref.provider)
  if (!provider) {
    return {
      reason: 'provider-missing',
      message: rt('providerMissing', { provider: ref.provider }),
    }
  }
  // A keyless provider that is unusable has lost its model, not its key: that is
  // reported below as the model being gone.
  if (!isProviderUsable(provider) && providerNeedsCredential(provider)) {
    return {
      reason: 'provider-not-configured',
      message: rt('providerNotReady', { provider: ref.provider }),
    }
  }
  if (!provider.models?.some((m) => m.id === ref.id)) {
    return {
      reason: 'model-missing',
      message: rt('modelUnavailable', { model: ref.id, provider: ref.provider }),
    }
  }
  if (opts.minimumTokens != null) {
    const window = opts.contextWindow ?? contextWindowFor(ref, lookup)
    if (window < opts.minimumTokens) {
      return {
        reason: 'context-too-small',
        message: rt('contextTooSmall', { window, minimum: opts.minimumTokens }),
      }
    }
  }
  return null
}

export type AvailabilityChange = {
  participant: Participant
  from: ParticipantAvailability
  to: ParticipantAvailability
}

/** Local engines: one shared process whose model slots are limited. */
export const LOCAL_ENGINES = ['llamacpp', 'mlx']

/** The local engine a participant runs on, or null for a remote provider. */
export function localEngineOf(p: Participant): string | null {
  return LOCAL_ENGINES.includes(p.model?.provider) ? p.model.provider : null
}

/** Re-evaluate every non-removed participant; sticky suspensions are kept. */
export function preflightParticipants(
  room: Room,
  opts: {
    lookup: ProviderLookup
    now: number
    minimumTokens: (p: Participant) => number
    contextWindow?: (ref: RoomModelRef) => number
  }
): { room: Room; changes: AvailabilityChange[] } {
  const changes: AvailabilityChange[] = []
  const participants = room.participants.map((p) => {
    if (p.removed) return p
    const current = p.availability
    if (current.state === 'unavailable' && STICKY_REASONS.includes(current.reason)) return p
    const problem = checkModel(p.model, opts.lookup, {
      minimumTokens: opts.minimumTokens(p),
      contextWindow: opts.contextWindow?.(p.model),
    })
    const next: ParticipantAvailability = problem
      ? { state: 'unavailable', reason: problem.reason, message: problem.message, at: opts.now }
      : { state: 'available' }
    const changed =
      current.state !== next.state ||
      (current.state === 'unavailable' &&
        next.state === 'unavailable' &&
        current.reason !== next.reason)
    if (!changed) return p
    const updated = { ...p, availability: next }
    changes.push({ participant: updated, from: current, to: next })
    return updated
  })
  return { room: { ...room, participants }, changes }
}

/**
 * Clear suspensions on resume/start and on edit, or for just `ids` when the
 * user retries those participants. Availability is checked again afterwards.
 */
export function clearSuspensions(room: Room, ids?: readonly string[] | null): Room {
  return {
    ...room,
    participants: room.participants.map((p) =>
      (!ids || ids.includes(p.id)) &&
      p.availability.state === 'unavailable' &&
      (STICKY_REASONS.includes(p.availability.reason) || p.availability.reason === 'busy')
        ? { ...p, availability: { state: 'unknown' } }
        : p
    ),
  }
}

export function markUnavailable(
  room: Room,
  participantId: string,
  reason: ParticipantUnavailableReason,
  message: string,
  now: number
): Room {
  return {
    ...room,
    participants: room.participants.map((p) =>
      p.id === participantId
        ? { ...p, availability: { state: 'unavailable', reason, message, at: now } }
        : p
    ),
  }
}

/**
 * A one-off room note about a participant's tools, or null when none is needed.
 *
 * The participant's `toolAccess` already carries what it runs with (the
 * controller forces it to `none` on a model that cannot use tools). This only
 * decides whether to announce something to the room once: a note is worth
 * showing when a participant asked for tools but its model cannot use them.
 * When tools are active the folder guidance lives in the system prompt instead,
 * so no room note is needed.
 */
export function effectiveToolAccess(
  p: Participant,
  lookup: ProviderLookup
): { note: string | null } {
  if (p.toolAccess === 'none') return { note: null }
  if (!modelSupportsTools(p.model, lookup)) {
    return { note: rt('noTools', { name: p.name }) }
  }
  return { note: null }
}
