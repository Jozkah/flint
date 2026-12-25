import { useEffect, useMemo, useState } from 'react'
import { ArrowUp, Check, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { answerFor, buildOptions } from '@/lib/askOptions'
import { PLAN_REVIEW_QUESTION_ID } from '@/lib/coworkPrompt'
import { pasteIsTextFirst } from '@/lib/composerIntake'
import { pasteFilePaths } from '@/lib/fileDrop'
import { readDroppedPaths } from '@/lib/droppedPaths'
import { isPlatformTauri } from '@/lib/platform/utils'

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp)$/i
import type {
  AskAnswer,
  AskRequestPayload,
  TodoList,
} from '@/types/coworkSession'
import { readAsDataUrl } from '@/lib/attachmentIntake'

type PastedImage = { dataUrl: string; name: string }

const readPastedImage = async (file: File): Promise<PastedImage> => ({
  dataUrl: await readAsDataUrl(file),
  name: file.name || 'pasted-image',
})

/**
 * The option mark: a radio dot for a single choice, a square for several. No
 * checkbox primitive exists in `ui/`.
 */
function OptionMark({ checked, multi }: { checked: boolean; multi: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        // `mt-[2px]` puts the mark on the cap height of the first line of the
        // label rather than the line box, so it reads as aligned with the text
        // whether the label wraps or not.
        'mt-[2px] flex size-4 shrink-0 items-center justify-center border-[1.5px] transition-[border-color,border-width,background-color] duration-150 ease-expo',
        multi ? 'rounded-[5px]' : 'rounded-full',
        checked
          ? multi
            ? 'border-primary bg-primary text-primary-foreground'
            : 'border-[4px] border-primary'
          : 'border-border-strong'
      )}
    >
      {checked && multi && <Check size={11} strokeWidth={3} />}
    </span>
  )
}

/** The staged plan, phase by phase, under a plan review question. */
function PlanSteps({ plan }: { plan?: TodoList | null }) {
  const phases = (plan?.phases ?? []).filter((p) => p.tasks.length > 0)
  if (phases.length === 0) return null
  const named = phases.length > 1 || !!phases[0].name.trim()
  return (
    <div
      data-testid="ask-plan-steps"
      className="mb-1 max-h-64 overflow-y-auto rounded-lg border-[0.8px] border-border bg-muted/40 px-3 py-2 text-[length:calc(var(--ui-font-base)*0.78125)] leading-5"
    >
      {phases.map((phase, pi) => (
        <div key={pi} className={cn(pi > 0 && 'mt-1.5')}>
          {named && phase.name.trim() && (
            <p className="font-medium text-foreground">{phase.name}</p>
          )}
          <ol className="list-decimal pl-5 text-muted-foreground marker:text-muted-foreground/70">
            {phase.tasks.map((task, ti) => (
              <li
                key={ti}
                className={cn(
                  'text-pretty',
                  (task.status === 'completed' ||
                    task.status === 'abandoned') &&
                    'line-through opacity-60'
                )}
              >
                {task.content}
              </li>
            ))}
          </ol>
        </div>
      ))}
    </div>
  )
}

/**
 * Inline card for the agent core's `ask` tool (see interaction.rs), rendered in
 * the transcript at the point the run asked -- the run is paused, but the user
 * can still scroll and type a normal reply instead of answering.
 *
 * One question at a time with paging, because a request may carry several.
 */
export function CoworkAskCard({
  requestId,
  request,
  onRespond,
  plan,
}: {
  requestId: string | null
  request: AskRequestPayload | null
  onRespond: (requestId: string, answers: AskAnswer[] | null) => void
  /** The session's staged todos, shown under a plan review question so the
   * user reviews the plan itself rather than a one-sentence summary. */
  plan?: TodoList | null
}) {
  const { t } = useTranslation()
  const [index, setIndex] = useState(0)
  /** Option ids, never labels: a label can change under a streamed update. */
  const [selected, setSelected] = useState<Record<string, string[]>>({})
  const [custom, setCustom] = useState<Record<string, string>>({})
  /** Pictures pasted into the written answer, per question. */
  const [pasted, setPasted] = useState<Record<string, PastedImage[]>>({})

  // A new request is a clean slate; keeping prior picks would silently answer
  // the next question with the previous one's selections.
  useEffect(() => {
    setIndex(0)
    setSelected({})
    setCustom({})
    setPasted({})
  }, [requestId])

  const questions = useMemo(() => request?.questions ?? [], [request])
  const question = questions[index]

  const fallbackLabel = t('common:askSomethingElse')
  /**
   * Rows per question, so the ids a selection refers to stay valid while the
   * user pages back and forth.
   */
  const rowsByQuestion = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildOptions>>()
    for (const q of questions) {
      map.set(q.id, buildOptions(q.options, fallbackLabel))
    }
    return map
  }, [questions, fallbackLabel])

  const isAnswered = (qid: string) => {
    const picks = selected[qid] ?? []
    if (picks.length === 0) return false
    const rows = rowsByQuestion.get(qid) ?? []
    const usingCustom = picks.some((id) => rows.find((r) => r.id === id)?.isCustom)
    return usingCustom
      ? !!custom[qid]?.trim() || (pasted[qid]?.length ?? 0) > 0
      : true
  }
  // The core rejects a response that doesn't answer every question exactly
  // once (`validate_results`), so submit stays closed until all are answered.
  const allAnswered = useMemo(
    () => questions.length > 0 && questions.every((q) => isAnswered(q.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [questions, selected, custom, pasted, rowsByQuestion]
  )

  if (!requestId || !question) return null

  const rows = rowsByQuestion.get(question.id) ?? []
  const picks = selected[question.id] ?? []
  const isLast = index === questions.length - 1

  const toggle = (id: string) => {
    setSelected((prev) => {
      const current = prev[question.id] ?? []
      const row = rows.find((r) => r.id === id)
      // Free text is exclusive with options: the contract allows one or the
      // other on a `QuestionResult`, never both.
      if (row?.isCustom) {
        return { ...prev, [question.id]: current.includes(id) ? [] : [id] }
      }
      const customIds = rows.filter((r) => r.isCustom).map((r) => r.id)
      const withoutCustom = current.filter((c) => !customIds.includes(c))
      if (!question.multi) {
        return {
          ...prev,
          [question.id]: withoutCustom.includes(id) ? [] : [id],
        }
      }
      return {
        ...prev,
        [question.id]: withoutCustom.includes(id)
          ? withoutCustom.filter((c) => c !== id)
          : [...withoutCustom, id],
      }
    })
  }

  const submit = () => {
    onRespond(
      requestId,
      questions.map((q) =>
        answerFor(
          q,
          rowsByQuestion.get(q.id) ?? [],
          selected[q.id] ?? [],
          custom[q.id] ?? '',
          pasted[q.id] ?? []
        )
      )
    )
  }

  const advance = () => (isLast ? submit() : setIndex((i) => i + 1))
  // Declining resolves the whole request as cancelled — the core has no
  // per-question skip, since every question must come back answered.
  const decline = () => onRespond(requestId, null)

  const selectedCount = picks.filter(
    (id) => !rows.find((r) => r.id === id)?.isCustom
  ).length

  return (
    <div
      className="flex w-full flex-col gap-1.5 overflow-hidden rounded-xl border-[0.8px] border-border-strong bg-card p-3 shadow-lift motion-safe:animate-rise-in"
      data-testid="cowork-ask-card"
      role="group"
      aria-label={question.question}
    >
      {/* Header: the question, with paging and dismiss kept out of its column
          so a long question wraps against the card edge, not the controls. */}
      <div className="mb-1 flex items-start gap-2">
        <p className="min-w-0 flex-1 text-[length:calc(var(--ui-font-base)*0.84375)] font-semibold leading-5 text-pretty">
          {question.question}
        </p>
        <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
          {questions.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => setIndex((i) => Math.max(0, i - 1))}
                disabled={index === 0}
                aria-label={t('common:askPrev')}
                className="grid size-6 place-items-center rounded-md transition-colors hover:bg-hover-btn hover:text-foreground disabled:opacity-30"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="px-0.5 text-xs tabular-nums">
                {index + 1}/{questions.length}
              </span>
              <button
                type="button"
                onClick={() =>
                  setIndex((i) => Math.min(questions.length - 1, i + 1))
                }
                disabled={isLast}
                aria-label={t('common:askNext')}
                className="grid size-6 place-items-center rounded-md transition-colors hover:bg-hover-btn hover:text-foreground disabled:opacity-30"
              >
                <ChevronRight size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={decline}
            aria-label={t('common:close')}
            className="ml-1 grid size-6 place-items-center rounded-md transition-colors hover:bg-hover-btn hover:text-foreground"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {question.id === PLAN_REVIEW_QUESTION_ID && <PlanSteps plan={plan} />}

      {/* Choices: one consistent vertical rhythm, inset from the card edge so
          nothing touches it, and the descriptions indented under their own
          labels rather than under the control. */}
      <div className="-mx-1 flex flex-col gap-px">
        {rows.map((row, i) => {
          const checked = picks.includes(row.id)
          return (
            <div key={row.id}>
              <button
                type="button"
                role={question.multi ? 'checkbox' : 'radio'}
                aria-checked={checked}
                onClick={() => toggle(row.id)}
                data-testid={row.isCustom ? 'ask-custom-option' : 'ask-option'}
                className={cn(
                  'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  'outline-none hover:bg-hover-row focus-visible:ring-[3px] focus-visible:ring-ring/40'
                )}
              >
                <OptionMark checked={checked} multi={Boolean(question.multi)} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[length:calc(var(--ui-font-base)*0.8125)] leading-5 font-medium">
                    {row.label}
                    {question.recommended === i && row.fromModel && (
                      <span className="ml-1.5 inline-flex h-[18px] items-center rounded-[5px] bg-success-tint px-1.5 align-[1px] text-[length:calc(var(--ui-font-base)*0.65625)] font-medium text-success">
                        {t('common:askRecommended')}
                      </span>
                    )}
                  </span>
                  {row.description && (
                    <span className="mt-0.5 block text-xs leading-4 text-muted-foreground text-pretty">
                      {row.description}
                    </span>
                  )}
                </span>
              </button>
              {/* The input belongs to the row that revealed it, indented to
                  the label column so it reads as part of that choice. */}
              {row.isCustom && checked && (
                <Input
                  autoFocus
                  value={custom[question.id] ?? ''}
                  onChange={(e) =>
                    setCustom((prev) => ({
                      ...prev,
                      [question.id]: e.target.value,
                    }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && isAnswered(question.id)) {
                      e.preventDefault()
                      advance()
                    }
                  }}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData?.items ?? [])
                      .filter((i) => i.type.startsWith('image/'))
                      .map((i) => i.getAsFile())
                      .filter((f): f is File => !!f)
                    const qid = question.id
                    // Copied cells bring a picture of them; the text is meant.
                    if (files.length > 0 && pasteIsTextFirst(e.clipboardData)) return
                    if (files.length === 0) {
                      // A copied image file in GNOME Files pastes as a URI.
                      // Only its own clipboard type is trusted; forgeable
                      // text stays text.
                      const named = isPlatformTauri()
                        ? pasteFilePaths(e.clipboardData)
                        : null
                      const images = named?.trusted
                        ? named.paths.filter((p) => IMAGE_PATH.test(p))
                        : null
                      if (!images?.length) return
                      e.preventDefault()
                      void readDroppedPaths(images)
                        .then(({ files: read }) => Promise.all(read.map(readPastedImage)))
                        .then((imgs) =>
                          setPasted((prev) => ({
                            ...prev,
                            [qid]: [...(prev[qid] ?? []), ...imgs],
                          }))
                        )
                      return
                    }
                    e.preventDefault()
                    void Promise.all(files.map(readPastedImage)).then(
                      (imgs) =>
                        setPasted((prev) => ({
                          ...prev,
                          [qid]: [...(prev[qid] ?? []), ...imgs],
                        }))
                    )
                  }}
                  placeholder={t('common:askSomethingElsePlaceholder')}
                  data-testid="ask-custom-input"
                  className="mt-1 mb-1 ml-9 h-8 w-[calc(100%-2.75rem)]"
                />
              )}
              {row.isCustom && checked && (pasted[question.id]?.length ?? 0) > 0 && (
                <div
                  className="mb-1 ml-9 flex flex-wrap gap-1.5"
                  data-testid="ask-pasted-images"
                >
                  {pasted[question.id].map((img, n) => (
                    <div key={n} className="group relative">
                      <img
                        src={img.dataUrl}
                        alt={img.name}
                        className="size-14 rounded-md border-[0.8px] border-border object-cover"
                      />
                      <button
                        type="button"
                        aria-label={t('common:close')}
                        onClick={() =>
                          setPasted((prev) => ({
                            ...prev,
                            [question.id]: (prev[question.id] ?? []).filter(
                              (_, j) => j !== n
                            ),
                          }))
                        }
                        className="absolute -right-1 -top-1 grid size-4 place-items-center rounded-full bg-foreground text-background opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="flex items-center gap-2 border-t border-dashed border-border pt-1.5 text-xs">
        <span className="text-muted-foreground">
          {question.multi && selectedCount > 0
            ? t('common:askSelectedCount', { count: selectedCount })
            : null}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="surface" size="sm" onClick={decline}>
            {t('common:skip')}
          </Button>
          <Button
            size="sm"
            disabled={isLast ? !allAnswered : !isAnswered(question.id)}
            // Distinct from the chevron's `askNext`: that only pages the view,
            // this is the primary action (record this answer, then move on).
            aria-label={isLast ? t('common:submit') : t('common:askContinue')}
            onClick={advance}
          >
            {isLast ? t('common:submit') : t('common:askContinue')}
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </div>
    </div>
  )
}
