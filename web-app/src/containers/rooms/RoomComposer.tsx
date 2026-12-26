import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ClearRoomDialog } from './ClearRoomDialog'
import type { ClearScope } from '@/lib/rooms/clearRoom'
import { ArrowUp, AtSign } from 'lucide-react'
import type { Address, Room } from '@/lib/rooms/types'
import { ROOM_LIMIT_CEILINGS } from '@/lib/rooms/types'
import { canExtendPastLimit, checkLimits } from '@/lib/rooms/limits'
import { canResumeOnMessage } from '@/lib/rooms/controllerCommands'
import { settleBeforeStart } from '@/lib/rooms/settleBeforeStart'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { isCompareRoom } from '@/lib/rooms/types'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { normalizeError, useRoomsApi, type RoomsUiError } from './roomsBindings'
import { activeParticipants, participantColor } from './roomUi'
import { selectClassName } from './RoomModelSelect'
import { RoomAvatar } from './RoomAvatar'
import { RoomPermissionMenu } from './RoomPermissionMenu'
import { canWrite } from '@/lib/rooms/permissionMode'
import { SlashCommandMenu } from '@/components/SlashCommandMenu'
import { slashOptionId } from '@/lib/slashCommands'
import { useSlashCommands } from '@/hooks/useSlashCommands'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { DropRim } from '@/components/ui/drop-rim'
import {
  dragHasFiles,
  inlineDroppedTexts,
  looksLikeDirectory,
  pasteFilePaths,
  dropFilePaths,
} from '@/lib/fileDrop'
import { baseName, readDroppedPaths } from '@/lib/droppedPaths'
import { pastedFiles, pasteIsTextFirst } from '@/lib/composerIntake'
import { isPlatformTauri } from '@/lib/platform/utils'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { insertMention, mentionAt, mentionOptions, mentionedTarget } from '@/lib/rooms/mentions'

const toValue = (a: Address) =>
  a.kind === 'participant' ? `participant:${a.participantId}` : a.kind

function fromValue(value: string): Address {
  if (value.startsWith('participant:')) {
    return { kind: 'participant', participantId: value.slice('participant:'.length) }
  }
  return value === 'moderator' ? { kind: 'moderator' } : { kind: 'room' }
}

export function RoomComposer({ room }: { room: Room }) {
  const compare = isCompareRoom(room)
  const { t } = useTranslation()
  const api = useRoomsApi()
  const id = useId()
  const spellCheckChatInput = useGeneralSetting((s) => s.spellCheckChatInput)
  const [text, setText] = useState('')
  const [to, setTo] = useState('room')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<RoomsUiError | null>(null)
  const [extendBy, setExtendBy] = useState(3)
  const textRef = useRef<HTMLTextAreaElement>(null)
  // Caret to place after a mention pick. Set in the same commit as the new
  // text, so a key typed right after the pick cannot land before it.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret === null) return
    pendingCaret.current = null
    textRef.current?.focus()
    textRef.current?.setSelectionRange(caret, caret)
  })
  const [dragOver, setDragOver] = useState(false)
  // The same `/` commands as the other composers, filtered for Rooms; a
  // command expands into the message the room receives.
  const [clearOpen, setClearOpen] = useState(false)
  const slash = useSlashCommands({
    surface: 'rooms',
    helpDescription: t('slash:builtin.help'),
    builtins: [
      {
        name: 'clear',
        description: t('rooms:clear.command'),
        run: () => setClearOpen(true),
      },
    ],
  })
  const clear = async (scope: ClearScope) => {
    setClearOpen(false)
    setError(null)
    try {
      await api.controller.clearRoom(room.id, scope)
    } catch (err) {
      setError(normalizeError(err))
    }
  }
  const changeText = (value: string) => {
    setText(value)
    slash.onTextChange(value)
  }
  // The `@name` being typed, which opens the participant list.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const trackMention = (value: string, caret: number) => {
    const next = mentionAt(value, caret)
    // Unchanged (a caret event after a keystroke): keep the highlighted row.
    if (next?.start === mention?.start && next?.query === mention?.query) return
    setMention(next)
    setMentionIndex(0)
  }
  // Set once the user picks an address chip themselves; a typed `@Name` then
  // no longer moves it.
  const [toChosen, setToChosen] = useState(false)

  /** The message the room gets for a draft, or null when nothing is sent. */
  const expand = async (body: string): Promise<string | null> => {
    const result = await slash.prepareSend(body)
    if (result.kind === 'handled') {
      setText('')
      return null
    }
    if (result.kind === 'error') {
      setError({ message: t('slash:error', { command: body.split(/\s/)[0], error: result.error }) })
      return null
    }
    return result.kind === 'message' ? result.text : body
  }

  // The room is not running and continuing would immediately hit a soft limit
  // (whether it stopped on that limit or concluded while already at it). A plain
  // message would only re-trip it, so offer to raise that limit and continue.
  // The hard 'ceiling' is not extendable.
  const limitOpts = { activeSince: Date.now(), callsMade: 0, speaking: true }
  const blocking =
    room.status === 'running' ? null : checkLimits(room, Date.now(), limitOpts)
  // Any soft limit that raising can clear offers Continue. A room already at a
  // fixed ceiling cannot be extended (Continue would re-stop at once), so it
  // gets a notice instead and no way to send.
  const extendable =
    blocking !== null && blocking !== 'ceiling' && canExtendPastLimit(room, Date.now(), limitOpts)
  const limitStop = extendable ? blocking : null
  const hardStop = blocking !== null && !extendable ? blocking : null
  // Continue is measured in rounds regardless of which limit was hit.
  const limitCeiling = ROOM_LIMIT_CEILINGS.maxRounds

  const send = async () => {
    const typed = text.trim()
    if (!typed || sending || hardStop) return
    setSending(true)
    setError(null)
    try {
      const body = await expand(typed)
      if (body === null) return
      // The message starts the room or wakes it, so ask what Start asks.
      if (
        canResumeOnMessage(room, Date.now()) &&
        !(await settleBeforeStart(room, api.updateRoomSettings))
      )
        return
      // The address shown, not a removed participant still held in `to` (F8-004).
      await api.controller.sendUserMessage(room.id, body, fromValue(current.value))
      setText('')
      setMention(null)
      setToChosen(false)
    } catch (err) {
      setError(normalizeError(err))
    } finally {
      setSending(false)
    }
  }

  const extend = async () => {
    if (sending) return
    setSending(true)
    setError(null)
    try {
      const typed = text.trim()
      const body = typed ? await expand(typed) : ''
      if (body === null) return
      await api.controller.extendLimit(
        room.id,
        extendBy,
        body || undefined,
        body ? fromValue(current.value) : undefined
      )
      setText('')
    } catch (err) {
      setError(normalizeError(err))
    } finally {
      setSending(false)
    }
  }

  const targets: Array<{ value: string; label: string; avatar?: ReactNode }> = [
    { value: toValue({ kind: 'room' }), label: t('rooms:composer.toRoom') },
    ...(room.moderator.enabled
      ? [
          {
            value: toValue({ kind: 'moderator' }),
            label: room.moderator.name || t('rooms:composer.toModerator'),
          },
        ]
      : []),
    ...activeParticipants(room).map((p) => ({
      value: toValue({ kind: 'participant', participantId: p.id }),
      label: p.name,
      avatar: <RoomAvatar model={p.model} name={p.name} color={participantColor(p.id)} size={16} />,
    })),
  ]
  // A narrow window gets the short hint, so it stays on one line.
  const narrow = useMediaQuery('(max-width: 640px)')
  const current = targets.find((x) => x.value === to) ?? targets[0]
  const mentionTargets = targets.filter((x) => x.value !== 'room')
  const mentionList = mention ? mentionOptions(mentionTargets, mention.query) : []
  const mentionOpen = mentionList.length > 0
  const pickMention = (target: (typeof targets)[number]) => {
    if (!mention) return
    // The text changed under the list (caret moved, text edited): do not
    // splice a name into the wrong place.
    if (text.slice(mention.start, mention.start + 1 + mention.query.length) !== `@${mention.query}`) {
      setMention(null)
      return
    }
    const next = insertMention(text, mention.start, mention.query, target.label)
    changeText(next.text)
    setTo(target.value)
    setMention(null)
    pendingCaret.current = next.caret
  }
  const placeholder = limitStop
    ? t('rooms:composer.placeholderExtend')
    : current.value === 'room'
      ? t(narrow ? 'rooms:composer.placeholderShort' : 'rooms:composer.placeholder')
      : t('rooms:composer.placeholderTo', { name: current.label })
  const ready = text.trim().length > 0 && !sending && !hardStop

  // Arrow keys move between the address chips, as in any radio group.
  const moveTarget = (step: number) => {
    const i = Math.max(0, targets.findIndex((x) => x.value === current.value))
    const next = targets[(i + step + targets.length) % targets.length]
    setTo(next.value)
    document.getElementById(`${id}-to-${next.value}`)?.focus()
  }

  // A room message is text, so a dropped file is added as its contents.
  const dropPaths = async (paths: string[]) => {
    const { files, folders, failed } = await readDroppedPaths(paths)
    await dropFiles(files, [...folders, ...failed.map((f) => f.path)].map(baseName))
  }

  const dropFiles = async (dropped: File[], unreadable: string[] = []) => {
    const folders = [
      ...unreadable,
      ...dropped.filter((f) => looksLikeDirectory(f)).map((f) => f.name),
    ]
    const read = await Promise.all(
      dropped
        .filter((f) => !looksLikeDirectory(f))
        .map(async (f) => ({
          name: f.name,
          text: /^(image|audio|video)\//.test(f.type)
            ? '\u0000'
            : await f.text().catch(() => '\u0000'),
        }))
    )
    const budget = ROOM_LIMIT_CEILINGS.maxTextLength - text.length - (text ? 2 : 0)
    const { text: added, skipped } = inlineDroppedTexts(read, budget)
    if (added) {
      changeText(text ? text + '\n\n' + added : added)
      textRef.current?.focus()
    }
    const unread = [...folders, ...skipped]
    setError(
      unread.length > 0
        ? { message: t('rooms:composer.dropSkipped', { files: unread.join(', ') }) }
        : null
    )
  }

  const mentionButton = () => {
    const value = text + (text && !text.endsWith(' ') ? ' @' : '@')
    changeText(value)
    trackMention(value, value.length)
    textRef.current?.focus()
  }

  return (
    // The fade lets the transcript dissolve into the composer instead of
    // stopping at a hard edge; the composer itself sits above it.
    <div data-composer className="relative shrink-0 px-3 pt-2 pb-3 max-sm:px-0 before:pointer-events-none before:absolute before:inset-x-0 before:-top-9 before:h-9 before:bg-gradient-to-b before:from-transparent before:to-card">
      <ClearRoomDialog
        open={clearOpen}
        running={room.status === 'running'}
        onCancel={() => setClearOpen(false)}
        onClear={(scope) => void clear(scope)}
      />
      <form
        data-drop-zone="true"
        onDragOver={(e) => {
          if (!dragHasFiles(e.dataTransfer)) return
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
        }}
        onDrop={(e) => {
          setDragOver(false)
          if (e.dataTransfer.files.length > 0) {
            e.preventDefault()
            void dropFiles(Array.from(e.dataTransfer.files))
            return
          }
          // WebKitGTK: a file-manager drop may arrive as URIs only. Anything
          // else (a dragged link or text) is left to the textarea.
          // Only GNOME's own drag type is trusted: a web page can name any
          // local path in the text a dragged link carries.
          const named = isPlatformTauri() ? dropFilePaths(e.dataTransfer) : null
          const paths = named?.trusted ? named.paths : null
          if (!paths) return
          e.preventDefault()
          void dropPaths(paths)
        }}
        className="relative z-10 mx-auto flex w-full max-w-[780px] flex-col rounded-xl max-sm:rounded-3xl border-[0.8px] border-border bg-card shadow-lift transition-[border-color,box-shadow,transform] duration-300 ease-expo focus-within:border-border-strong focus-within:ring-[3px] focus-within:ring-ring/25 focus-within:shadow-pop motion-safe:focus-within:-translate-y-0.5"
        onSubmit={(e) => {
          e.preventDefault()
          void (limitStop ? extend() : send())
        }}
      >
        <DropRim active={dragOver} />
        {limitStop && (
          <p
            className="mx-2.5 mt-2.5 rounded-lg bg-warning-tint px-2.5 py-1.5 text-xs text-warning"
            data-testid="room-limit-notice"
          >
            {t('rooms:composer.limitReached', {
              // A compare room spends one round per question.
              limit:
                compare && limitStop === 'maxRounds'
                  ? t('rooms:usage.questions')
                  : t(`rooms:limits.${limitStop}`),
            })}
          </p>
        )}
        {hardStop && (
          <p
            className="mx-2.5 mt-2.5 rounded-lg bg-warning-tint px-2.5 py-1.5 text-xs text-warning"
            data-testid="room-hard-cap-notice"
          >
            {t('rooms:composer.hardCap', {
              limit:
                compare && hardStop === 'maxRounds'
                  ? t('rooms:usage.questions')
                  : hardStop === 'ceiling'
                    ? t('rooms:limits.maxTurns')
                    : t(`rooms:limits.${hardStop}`),
            })}
          </p>
        )}
        <div className="flex min-w-0 items-center gap-1.5 px-2.5 pt-2 text-xs">
          <span aria-hidden className="text-muted-foreground">
            {t('rooms:composer.toShort')}
          </span>
          <div
            role="radiogroup"
            aria-label={t('rooms:composer.to')}
            data-testid="room-composer-to"
            className="-my-1 flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {targets.map((x) => {
              const on = x.value === current.value
              return (
                <button
                  key={x.value}
                  id={`${id}-to-${x.value}`}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  onClick={() => {
                    setTo(x.value)
                    setToChosen(true)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                      e.preventDefault()
                      moveTarget(1)
                    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                      e.preventDefault()
                      moveTarget(-1)
                    }
                  }}
                  className={cn(
                    'inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border-[0.8px] pr-2.5 pl-[5px] text-xs outline-hidden transition-[background-color,border-color,color,transform] duration-150 ease-expo focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96]',
                    on
                      ? 'border-border-strong bg-accent font-medium text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:border-border-strong hover:text-foreground'
                  )}
                >
                  {x.avatar ?? <AtSign aria-hidden className="ml-0.5 size-[13px]" />}
                  <span className="max-w-32 truncate">{x.label}</span>
                </button>
              )
            })}
          </div>
        </div>
        {slash.open && (
          <SlashCommandMenu
            items={slash.visible}
            activeIndex={slash.activeIndex}
            listId={`${id}-slash`}
            help={slash.helpOpen}
            onActiveChange={slash.setActiveIndex}
            onSelect={(item) => changeText(slash.pick(item))}
          />
        )}
        {mentionOpen && (
          <div
            id={`${id}-mention`}
            role="listbox"
            aria-label={t('rooms:composer.mention')}
            data-testid="room-mention-list"
            className="mx-2.5 mt-2 max-h-48 overflow-y-auto rounded-lg border-[0.8px] border-border bg-popover p-1 text-sm shadow-pop"
          >
            {mentionList.map((x, i) => (
              <div
                key={x.value}
                id={`${id}-mention-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === mentionIndex}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pickMention(x)
                }}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1',
                  i === mentionIndex ? 'bg-accent text-foreground' : 'text-muted-foreground'
                )}
              >
                {x.avatar ?? <AtSign aria-hidden className="size-[13px]" />}
                <span className="truncate">{x.label}</span>
              </div>
            ))}
          </div>
        )}
        <label htmlFor={`${id}-text`} className="sr-only">
          {t('rooms:composer.label')}
        </label>
        <textarea
          spellCheck={spellCheckChatInput}
          id={`${id}-text`}
          ref={textRef}
          value={text}
          aria-autocomplete="list"
          aria-controls={
            mentionOpen ? `${id}-mention` : slash.open ? `${id}-slash` : undefined
          }
          aria-activedescendant={
            mentionOpen
              ? `${id}-mention-${mentionIndex}`
              : slash.open && slash.visible.length > 0
                ? slashOptionId(`${id}-slash`, slash.activeIndex)
                : undefined
          }
          rows={2}
          maxLength={ROOM_LIMIT_CEILINGS.maxTextLength}
          placeholder={placeholder}
          aria-describedby={`${id}-hint`}
          onChange={(e) => {
            const value = e.target.value
            changeText(value)
            trackMention(value, e.target.selectionStart ?? value.length)
            // A message to everyone that starts with `@Name` moves the address
            // chip to that participant, so the reader sees where it goes
            // before sending; a chip the user picked is left alone.
            if (!toChosen) {
              const named = mentionedTarget(value, mentionTargets)
              if (named) setTo(named.value)
              else if (current.value !== 'room' && mentionedTarget(text, mentionTargets)) setTo('room')
            }
          }}
          onSelect={(e) => {
            const box = e.currentTarget
            trackMention(box.value, box.selectionStart ?? box.value.length)
          }}
          onPaste={(e) => {
            const { files } = pastedFiles(e.clipboardData?.items ?? [])
            if (files.length > 0 && !pasteIsTextFirst(e.clipboardData)) {
              e.preventDefault()
              void dropFiles(files)
              return
            }
            // Files copied in GNOME Files paste as URIs, not files. Only its
            // own clipboard type is trusted; forgeable text stays text here.
            const named = isPlatformTauri() ? pasteFilePaths(e.clipboardData) : null
            if (!named?.trusted) return
            e.preventDefault()
            void dropPaths(named.paths)
          }}
          onKeyDown={(e) => {
            // An IME confirming a candidate owns Enter and Tab.
            if (mentionOpen && (e.nativeEvent.isComposing || e.keyCode === 229)) return
            if (mentionOpen) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const step = e.key === 'ArrowDown' ? 1 : -1
                setMentionIndex((i) => (i + step + mentionList.length) % mentionList.length)
                return
              }
              if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') {
                e.preventDefault()
                pickMention(mentionList[Math.min(mentionIndex, mentionList.length - 1)])
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setMention(null)
                return
              }
            }
            const slashKey = slash.onKeyDown(e)
            if (typeof slashKey === 'string') {
              changeText(slashKey)
              return
            }
            if (slashKey) return
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void (limitStop ? extend() : send())
            }
          }}
          data-testid="room-composer-text"
          className="block min-h-[calc(2lh+0.75rem)] w-full resize-none border-0 bg-transparent px-3 pt-1.5 pb-1.5 text-[length:calc(var(--ui-font-base)*0.84375)] leading-normal text-foreground outline-hidden placeholder:truncate placeholder:text-muted-foreground"
        />
        <div className="flex items-center justify-between gap-2 px-2 pb-2 max-sm:px-2.5 max-sm:pb-2.5">
          <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            aria-label={t('rooms:composer.mention')}
            title={t('rooms:composer.mention')}
            onClick={mentionButton}
            className="grid size-7 cursor-pointer place-items-center rounded-[7px] max-sm:size-10 max-sm:rounded-full max-sm:bg-secondary dark:max-sm:bg-accent max-sm:shadow-[inset_0_0_0_0.8px_var(--border)] text-secondary-foreground outline-hidden transition-[background-color,color,transform] duration-150 ease-expo hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96] [&_svg]:size-[15px]"
          >
            <AtSign aria-hidden />
          </button>
          {/* What the room may do without asking: Cowork's menu, saved with the room. */}
          {room.folder && activeParticipants(room).some(canWrite) && (
            <RoomPermissionMenu room={room} />
          )}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            {/* One footer row: the shortcut hint only shows where it fits. */}
            <span
              id={`${id}-hint`}
              className="hidden whitespace-nowrap text-[length:calc(var(--ui-font-base)*0.71875)] text-subtle-foreground sm:inline"
              hidden={Boolean(limitStop) || undefined}
            >
              {t('rooms:composer.hint')}
            </span>
            {limitStop ? (
              <>
                <label
                  htmlFor={`${id}-extend`}
                  className="whitespace-nowrap text-xs text-muted-foreground"
                >
                  {t(compare ? 'rooms:composer.extendByQuestions' : 'rooms:composer.extendBy')}
                </label>
                <input
                  id={`${id}-extend`}
                  type="number"
                  min={1}
                  max={limitCeiling}
                  value={extendBy}
                  onChange={(e) => setExtendBy(Math.max(1, Number(e.target.value) || 1))}
                  className={`${selectClassName} h-7 w-16 tabular-nums`}
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={sending}
                  aria-keyshortcuts="Control+Enter"
                >
                  {t('rooms:composer.continue')}
                </Button>
              </>
            ) : (
              <button
                type="submit"
                aria-label={t('rooms:composer.send')}
                disabled={!ready}
                data-ready={ready || undefined}
                className="grid size-7 cursor-pointer place-items-center rounded-lg max-sm:size-11 max-sm:rounded-full border border-primary bg-grad text-on-grad outline-hidden transition-[transform,opacity,filter,box-shadow] duration-250 ease-expo hover:brightness-110 focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96] disabled:cursor-default disabled:opacity-55 data-ready:shadow-pop motion-safe:data-ready:animate-send-ready dark:border-white/80"
              >
                <ArrowUp aria-hidden className="size-3.5" strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
        {error && (
          <p role="alert" className="px-3 pb-2.5 text-xs text-destructive">
            {error.message}
          </p>
        )}
      </form>
    </div>
  )
}
