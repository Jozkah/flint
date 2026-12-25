import { rt } from './text'
import { estimateTokens } from '@/lib/context-manager'
import { compactionHeadroom } from '@/lib/compaction'
import {
  defaultProviderLookup,
  knownWindowFor,
  preflightParticipants,
  resolveModel,
  type ProviderLookup,
} from './availability'
import { serverReportedLimit, type EndpointBinding } from '@/lib/contextLimitRecovery'
import { modelMaxOutputTokens } from '@/lib/modelLimits'
import { learnServerLimit } from '@/lib/runningWindow'
import { thinksFirst } from '@/lib/utilityAgents'
import {
  FALLBACK_CONTEXT_WINDOW,
  buildSystemPrompt,
  isProjectable,
  type SpeakerIdentity,
} from './context'
import { checkLimits, clampLimits, breachNote, type LimitBreach } from './limits'
import { toRoomPersistenceError } from './persistence'
import { activeParticipants } from './policy'
import { speaksNext, userAddress } from './addressing'
import { messagesFromJournal, repairJournal } from './recovery'
import { compareHistory } from './compareGrid'
import {
  ROOM_LIMIT_CEILINGS,
  ROOM_SCHEMA_VERSION,
  type LiveTurn,
  type Room,
  type RoomJournalRecord,
  type RoomMessage,
  type RoomModelRef,
  type RoomNote,
  type ToolAccess,
} from './types'
import { modelKey, truncate } from './engineText'
import { roomForResults } from './stepContext'
import {
  type EngineUpdate,
  type EngineDeps,
  type RunOptions,
  RunAborted,
  BRIEF_PATIENCE_MS,
  CONTEXT_MIN_EXTRA_TOKENS,
  DEFAULT_TOOL_GROWTH_TOKENS,
} from './engineShared'

/**
 * The state a room run holds, its plumbing (persistence, events, limits,
 * context windows) and its lifecycle steps. Model calls are added by
 * `RoomRunTurns` (`engineTurns.ts`), the commands by `RoomRun` (`engine.ts`).
 */
export class RoomRunBase {
  room!: Room
  records: RoomJournalRecord[] = []
  messages: RoomMessage[] = []
  calls = 0
  activeSince: number | null = null
  readonly errorStreaks = new Map<string, number>()
  readonly summaryCache = new Map<string, string>()
  /**
   * Compare rooms: one summary cache per participant. Each one's history holds
   * only the user and itself, so a summary written for one never reaches another.
   */
  readonly compareSummaryCaches = new Map<string, Map<string, string>>()
  /** The live turn in flight, so compaction can flag itself on it. */
  protected activeLive: LiveTurn | null = null
  readonly toolNoted = new Set<string>()
  /** The windows models were last said to run in, by whoever runs them. */
  readonly runningWindows = new Map<string, number>()
  /**
   * Providers whose server was waited for in vain, until it answers. The next
   * speaker is often on the same one, and would sit through the same wait.
   */
  readonly downProviders = new Set<string>()
  /** Per participant: how far recent tool turns grew past their prompt. */
  readonly toolGrowth = new Map<string, number[]>()
  /** What the definitions of a participant's tools took of its last request. */
  readonly toolSizes = new Map<string, number>()
  /** Participants whose window has no room for any tool. */
  readonly noToolRoom = new Set<string>()
  droppedNoted = false
  /** Compare rooms: participant id -> the question its current turn answers. */
  readonly compareTargets = new Map<string, string>()
  /** Each isolated participant's workspace path this run, made on first use. */
  readonly workspaces = new Map<string, string>()
  readonly lookup: ProviderLookup

  constructor(
    readonly roomId: string,
    readonly deps: EngineDeps,
    readonly signal: AbortSignal,
    readonly opts: RunOptions
  ) {
    this.lookup = deps.lookupProvider ?? defaultProviderLookup
  }

  // ---- plumbing -----------------------------------------------------------

  emit(update: EngineUpdate) {
    try {
      this.deps.onUpdate?.(update)
    } catch (e) {
      console.warn('[rooms] update listener failed', e)
    }
  }

  accrue() {
    if (this.activeSince == null) return
    const t = this.deps.now()
    this.room = {
      ...this.room,
      usage: {
        ...this.room.usage,
        activeMs: this.room.usage.activeMs + Math.max(0, t - this.activeSince),
      },
    }
    this.activeSince = t
  }

  async save(patch: Partial<Room> = {}) {
    this.accrue()
    const next: Room = { ...this.room, ...patch, updatedAt: this.deps.now() }
    try {
      this.room = await this.deps.persistence.saveRoom(next)
    } catch (e) {
      throw toRoomPersistenceError(e)
    }
    this.emit({ type: 'room', room: this.room })
  }

  async append(record: RoomJournalRecord): Promise<RoomJournalRecord> {
    let stored: RoomJournalRecord
    try {
      stored = await this.deps.persistence.appendRoomRecord(this.roomId, record)
    } catch (e) {
      throw toRoomPersistenceError(e)
    }
    this.records.push(stored)
    if (stored.type === 'message') this.messages.push(stored.message)
    this.emit({ type: 'record', roomId: this.roomId, record: stored })
    return stored
  }

  message(partial: Partial<RoomMessage> & Pick<RoomMessage, 'author' | 'kind' | 'text'>): RoomMessage {
    return {
      v: ROOM_SCHEMA_VERSION,
      id: this.deps.newId(),
      roomId: this.roomId,
      seq: 0,
      turnId: null,
      to: { kind: 'room' },
      round: this.room.round,
      createdAt: this.deps.now(),
      status: 'complete',
      ...partial,
      text: truncate(partial.text),
    }
  }

  async appendMessage(m: RoomMessage): Promise<RoomMessage> {
    const stored = await this.append({ type: 'message', message: m })
    return stored.type === 'message' ? stored.message : m
  }

  async system(text: string, note?: RoomNote) {
    const last = this.messages[this.messages.length - 1]
    if (last && last.kind === 'system' && last.text === text) return
    await this.appendMessage(
      this.message({ author: { kind: 'system' }, kind: 'system', text, ...(note ? { note } : {}) })
    )
  }

  /** A system note from `rooms:notes.*`, stored as its key so it is drawn in the current language. */
  async note(key: string, values?: Record<string, string | number>) {
    await this.system(rt(key, values), values ? { key, values } : { key })
  }

  checkAbort() {
    if (this.signal.aborted) throw new RunAborted()
  }

  breach(speaking: boolean): LimitBreach | null {
    return checkLimits(this.room, this.deps.now(), {
      activeSince: this.activeSince,
      callsMade: this.calls,
      speaking,
    })
  }

  /**
   * The reply cap for one call: the room's per-turn limit, held to the most the
   * model itself can write when its entry says (Edit Model), and to half of its
   * `window`: a server counts the cap with the prompt and refuses the two
   * together. Beside tools it is a quarter, or a long reply would leave them no
   * room. A window of 0, one nobody knows, holds nothing.
   */
  maxOutputTokens(
    model?: RoomModelRef,
    tools = false,
    window = model ? this.contextWindow(model) : 0
  ): number {
    const room = clampLimits(this.room.limits).maxOutputTokensPerTurn
    if (!model) return room
    const own = modelMaxOutputTokens(resolveModel(model, this.lookup).model)
    const share = window > 0 ? Math.floor(window / (tools ? 4 : 2)) : room
    return Math.min(room, own ?? room, share)
  }

  /**
   * The cap for a summary of up to `wanted` tokens. Most servers count thinking
   * toward it, so a model that thinks first is given room for that.
   */
  summaryCap(model: RoomModelRef, wanted: number): number {
    if (!thinksFirst.has(model.id)) return Math.min(wanted, this.maxOutputTokens(model))
    const own = modelMaxOutputTokens(resolveModel(model, this.lookup).model)
    return Math.min(
      ROOM_LIMIT_CEILINGS.maxOutputTokensPerTurn,
      own ?? Infinity,
      Math.floor(this.contextWindow(model) / 2)
    )
  }

  /** The window the discussion is kept to: a small one where nobody knows it. */
  contextWindow(model: RoomModelRef): number {
    return this.statedWindow(model) ?? FALLBACK_CONTEXT_WINDOW
  }

  /** The window somebody said `model` has, else null. */
  statedWindow(model: RoomModelRef): number | null {
    const running = this.runningWindows.get(modelKey(model))
    // The participant's own model decides: its Max Context Tokens when set.
    const userSet = this.deps.compaction?.(model).window
    const known =
      userSet != null && userSet > 0
        ? Math.min(userSet, running ?? userSet)
        : (running ?? this.deps.contextWindow?.(model) ?? knownWindowFor(model, this.lookup))
    // A server that said what its window really is outranks any setting.
    const learned = serverReportedLimit(this.endpointOf(model))?.contextTokens
    return known === null ? (learned ?? null) : Math.min(known, learned ?? known)
  }

  /**
   * Ask whoever runs `model` for its window. All else only describes a model; a
   * server of the user's own often runs it in far less.
   */
  async askWindow(model: RoomModelRef) {
    const running = await this.deps.runningWindow?.(model, this.signal)
    if (running) this.runningWindows.set(modelKey(model), running)
  }

  private endpointOf({ provider, id }: RoomModelRef): EndpointBinding {
    return { provider, baseUrl: this.lookup(provider)?.base_url ?? '', model: id }
  }

  /** How long to wait for the server of `model`, when not the usual time. */
  patienceFor(model: RoomModelRef): { patienceMs?: number } {
    return this.downProviders.has(model.provider) ? { patienceMs: BRIEF_PATIENCE_MS } : {}
  }

  /** Remember the window a server named in a refusal for length. Whether that is news. */
  learnWindow(model: RoomModelRef, limit: number | null | undefined): boolean {
    if (limit == null || !(limit > 0)) return false
    if (limit >= (this.statedWindow(model) ?? Infinity)) return false
    learnServerLimit(this.endpointOf(model), {
      contextTokens: Math.floor(limit),
      requestTokens: null,
      via: 'known-message',
    })
    return true
  }

  /**
   * Seed the summary cache from the dividers already in the journal, so a
   * resumed room builds on the summary it had instead of rereading everything.
   * A divider records how many discussion messages it folded; the summary
   * covers exactly that leading part.
   */
  seedSummaryCache() {
    // A compare room's dividers summarise one participant's own history; the
    // shared cache would hand it to the others.
    if (this.room.mode === 'compare') return
    const projectable = this.messages.filter(isProjectable)
    for (const m of this.messages) {
      const c = m.compaction
      if (!c || !c.summary.trim() || !(c.summarizedCount > 0)) continue
      // Messages at the time the divider was written are a prefix of these.
      const at = projectable[Math.min(c.summarizedCount, projectable.length) - 1]
      if (at && !this.summaryCache.has(at.id)) this.summaryCache.set(at.id, c.summary)
    }
  }

  /** The summary cache a speaker's prompts read and fill. */
  summaryCacheFor(speaker: SpeakerIdentity): Map<string, string> {
    if (this.room.mode !== 'compare' || speaker.kind !== 'participant') return this.summaryCache
    const id = speaker.participant.id
    let cache = this.compareSummaryCaches.get(id)
    if (!cache) {
      cache = new Map()
      this.compareSummaryCaches.set(id, cache)
    }
    return cache
  }

  /** How much the next tool turn of this participant is expected to add. */
  growthHeadroom(participantId: string, access: ToolAccess, window: number): number {
    const results = compactionHeadroom(this.toolGrowth.get(participantId) ?? [], window)
    const size = this.toolSizes.get(participantId)
    // Not known before its first turn.
    if (size === undefined) return results || DEFAULT_TOOL_GROWTH_TOKENS[access]
    return size + Math.max(results, roomForResults(window))
  }

  // ---- lifecycle -----------------------------------------------------------

  async load() {
    const { room, journal } = await this.deps.persistence.getRoom(this.roomId)
    this.room = { ...room, limits: clampLimits(room.limits) }
    this.records = await repairJournal(this.roomId, journal, this.deps.persistence)
    this.messages = messagesFromJournal(this.roomId, this.records)
    this.seedSummaryCache()
  }

  async stopForLimit(limit: LimitBreach) {
    const note = breachNote(limit)
    await this.note(note.key, note.values)
    await this.save({ status: 'stopped', stopReason: { kind: 'limit', limit } })
  }

  async pauseNoParticipants(message: string) {
    await this.system(message)
    await this.save({
      status: 'paused',
      stopReason: { kind: 'no-participants', message },
      nextSpeakerId: null,
    })
  }

  async handleAbort() {
    const intent = this.opts.intent?.() ?? 'pause'
    if (intent === 'stop') {
      await this.note('stoppedByUser')
      await this.save({ status: 'stopped', stopReason: { kind: 'user' } })
    } else {
      await this.note(intent === 'cancel-turn' ? 'turnCancelled' : 'pausedByUser')
      await this.save({ status: 'paused', stopReason: { kind: 'user' } })
    }
  }

  /** Re-check availability. Returns false (after pausing) when too few remain. */
  async preflight(minimum: number): Promise<boolean> {
    const { room, changes } = preflightParticipants(this.room, {
      lookup: this.lookup,
      now: this.deps.now(),
      minimumTokens: (p) =>
        estimateTokens(buildSystemPrompt(this.room, { kind: 'participant', participant: p })) +
        this.maxOutputTokens(p.model) +
        CONTEXT_MIN_EXTRA_TOKENS,
      contextWindow: (ref) => this.contextWindow(ref),
    })
    this.room = room
    for (const c of changes) {
      if (c.to.state === 'unavailable') {
        await this.note('unavailableNote', { name: c.participant.name, message: c.to.message })
      } else if (c.from.state === 'unavailable') {
        await this.note('availableAgain', { name: c.participant.name })
      }
    }
    return this.ensureEnough(minimum)
  }

  async ensureEnough(minimum: number): Promise<boolean> {
    const count = activeParticipants(this.room).length
    if (count >= minimum) return true
    await this.pauseNoParticipants(
      minimum >= 2
        ? rt('fewerThanTwo', { count: String(count) })
        : rt('noneAvailablePaused')
    )
    return false
  }

  async drainUserMessages() {
    const pending = this.opts.drainUserMessages?.() ?? []
    for (const m of pending) {
      const to = userAddress(this.room, m.text, m.to)
      this.room = { ...this.room, ...speaksNext(this.room, to) }
      await this.appendMessage(
        this.message({ author: { kind: 'user' }, kind: 'user', text: m.text, to })
      )
    }
  }

  /**
   * The messages a prompt is built from. A compare participant sees the
   * questions up to the one it answers, each followed by its own answer, so an
   * answer given later (a replay) sits next to its question.
   */
  historyFor(speaker: SpeakerIdentity): RoomMessage[] {
    if (this.room.mode !== 'compare' || speaker.kind !== 'participant') return this.messages
    const target = this.compareTargets.get(speaker.participant.id) ?? null
    return compareHistory(this.messages, speaker.participant.id, target)
  }
}
