import { ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  CheckList,
  PathGroup,
  SectionHeading,
} from './cowork-run-summary/RunSummaryParts'
import { BrowserVerifyEvidence } from '@/containers/BrowserVerifyPanel'
import type { VerifyReport } from '@/lib/browserVerify'
import { useTranslation } from '@/i18n/react-i18next-compat'
import type { ChangeDestination, CompletionSummary } from '@/lib/coworkOrigins'
import { notOfferedForSummary } from '@/lib/coworkUnresolvedPresentation'
import {
  checkVerdict,
  deriveRunOutcome,
  summarizeVerification,
  type RunOutcome,
  type RunStatus,
  type TreeKind,
  type VerificationSummary,
} from '@/lib/coworkRunOutcome'

type TFn = ReturnType<typeof useTranslation>['t']

/**
 * What the run actually did, stated by the application.
 *
 * Deliberately not part of the assistant's message. The model is the one party
 * that cannot be trusted to report on its own run: it writes the transcript
 * this is derived from, and "I updated three files" costs it nothing to say
 * whether or not it happened. So this is counted from the ledger and the tool
 * record, rendered in its own frame, and labelled as Flint's record rather than
 * the model's account.
 *
 * Each group says exactly what is known. "Flint changed" is claimed only where a
 * file tool succeeded; a check is "passed" only where Flint ran it and saw it
 * exit cleanly; anything the assistant merely said is shown as unverified.
 *
 * The outcome is derived once, by `deriveRunOutcome`, and this component only
 * renders it — so its status cannot disagree with any other surface reading
 * the same derivation.
 */
export type CoworkRunSummaryProps = {
  /** The derived outcome. When absent, one is derived from `summary` alone. */
  outcome?: RunOutcome
  /** The ledger's counted summary, for callers that have nothing else. */
  summary?: CompletionSummary | null
  /** Opens a Flint-written file. Offered only where it resolves. */
  onOpenPath?: (path: string) => void
  /** Whether `onOpenPath` can open this path. */
  canOpenPath?: (path: string) => boolean
  onReviewChanges?: () => void
  onContinue?: () => void
  /** Re-sends the last request. Offered only for stops that support it. */
  onRetry?: () => void
  /** Opens the place where a checkpoint can be restored. */
  onRestore?: () => void
  /**
   * "Verify in browser" runs for this session, newest first: evidence the
   * user asked for, shown with the run's own checks.
   */
  browserChecks?: VerifyReport[]
}

const EMPTY_SUMMARY: CompletionSummary = {
  janWrites: [],
  janWritesOverExisting: [],
  preExisting: [],
  observed: [],
  unknown: [],
  baseline: 'none',
  tree: null,
}

function statusLabel(t: TFn, status: RunStatus): string {
  switch (status) {
    case 'running':
      return t('results:status.running')
    case 'completed':
      return t('results:status.completed')
    case 'failed':
      return t('results:status.failed')
    case 'cancelled':
      return t('results:status.cancelled')
    case 'partial':
      return t('results:status.partial')
  }
}

function locationText(t: TFn, kind: TreeKind): string {
  switch (kind) {
    case 'sandbox':
      return t('results:location.sandbox')
    case 'worktree':
      return t('results:location.worktree')
    case 'user-checkout':
      return t('results:location.userCheckout')
    case 'none':
      return t('results:location.none')
  }
}


const failureText = (
  t: TFn,
  failure: VerificationSummary['failures'][number]
): string =>
  failure.exitCode !== null
    ? t('results:checks.summary.failedWithCode', {
        command: failure.command,
        code: failure.exitCode,
      })
    : t('results:checks.summary.failedNoCode', { command: failure.command })

/**
 * The checks, summarised in plain sentences from what was recorded: passes
 * only where a check completed with exit 0, each failure with its exit code,
 * and every check that did not finish, was not run or left no exit status.
 */
function verificationLines(
  t: TFn,
  summary: VerificationSummary
): { key: string; text: string }[] {
  const lines: { key: string; text: string }[] = []
  if (summary.allPassed) {
    lines.push({
      key: 'passed',
      text: summary.testsPassed
        ? t('results:checks.summary.allTestsPassed')
        : t('results:checks.summary.allChecksPassed'),
    })
  } else if (summary.passed > 0) {
    lines.push({
      key: 'passed',
      text: t('results:checks.summary.somePassed', {
        passed: summary.passed,
        total: summary.total,
      }),
    })
  }
  summary.failures.forEach((failure, index) =>
    lines.push({
      key: `failed-${index}`,
      text: failureText(t, failure),
    })
  )
  const counted = [
    ['didNotFinish', summary.didNotFinish],
    ['notRun', summary.notRun],
    ['unknown', summary.unknown],
    ['running', summary.running],
  ] as const
  for (const [key, count] of counted) {
    if (count > 0)
      lines.push({ key, text: t(`results:checks.summary.${key}`, { count }) })
  }
  if (summary.visualNotChecked) {
    lines.push({
      key: 'visual',
      text: t('results:checks.summary.visualNotChecked'),
    })
  }
  return lines
}

export function CoworkRunSummary(props: CoworkRunSummaryProps) {
  const { t } = useTranslation()
  const outcome =
    props.outcome ??
    deriveRunOutcome({
      running: false,
      stoppedBy: 'done',
      turns: [],
      summary: props.summary ?? EMPTY_SUMMARY,
      destination: null,
      tree: props.summary?.tree ?? null,
      sessionId: null,
      checkpoints: [],
      handlers: {
        openResult: false,
        reviewChanges: false,
        continue: false,
        retry: false,
      },
    })
  const { changes, resultLocation } = outcome
  const notOffered = notOfferedForSummary(outcome)

  const openable = (path: string) =>
    Boolean(props.onOpenPath) && (props.canOpenPath?.(path) ?? true)

  const group = (label: string, paths: readonly string[], showFolder = false) =>
    paths.length === 0 ? null : (
      <PathGroup
        key={label}
        label={label}
        paths={paths}
        showFolder={showFolder}
        openable={openable}
        onOpenPath={props.onOpenPath}
      />
    )

  // Only this session's own writes are listed. Files that were already
  // changed, or changed by something else while it ran, are not its work: a
  // checkout with thousands of uncommitted files turned this card into a
  // wall of paths that said nothing about the run.
  const nothingFound =
    changes.janAuthored.length === 0 &&
    changes.janWritesOverExisting.length === 0

  const verification = summarizeVerification(outcome)
  const firstOpenable = resultLocation.paths.find(openable)
  const actionButton = (
    key: string,
    label: string,
    onClick: (() => void) | undefined
  ) =>
    onClick ? (
      <Button
        key={key}
        // Continuing is the way forward; the rest are side roads.
        variant={key === 'continue' ? 'default' : 'surface'}
        size="sm"
        className="pointer-coarse:h-11"
        onClick={onClick}
      >
        {label}
      </Button>
    ) : null

  const actions = outcome.nextActions
    .map((action) => {
      switch (action) {
        case 'open-result':
          return firstOpenable
            ? actionButton(action, t('results:actions.openResult'), () =>
                props.onOpenPath?.(firstOpenable)
              )
            : null
        case 'review-changes':
          return actionButton(
            action,
            t('results:actions.reviewChanges'),
            props.onReviewChanges
          )
        case 'retry':
          return actionButton(action, t('results:actions.retry'), props.onRetry)
        case 'restore':
          return actionButton(
            action,
            t('results:actions.restore'),
            props.onRestore
          )
        case 'continue':
          return actionButton(
            action,
            t('results:actions.continue'),
            props.onContinue
          )
      }
    })
    .filter(Boolean)
  const offersRetry =
    outcome.nextActions.includes('retry') && Boolean(props.onRetry)

  return (
    <section
      // Labelled, so it is reachable as its own region rather than read as a
      // continuation of the message above it.
      aria-label={t('common:coworkOrigins.title')}
      data-testid="cowork-run-summary"
      data-status={outcome.status}
      data-session-id={outcome.source.sessionId ?? undefined}
      data-run-id={outcome.source.runId ?? undefined}
      // One quiet line, like the steps row, until opened: under every run a
      // full card grew tiresome.
      className="my-1 rounded-xl text-[length:calc(var(--ui-font-base)*0.8125)] has-[details[open]]:border-[0.8px] has-[details[open]]:border-border has-[details[open]]:bg-card"
    >
      {/* Closed however the run ended. Why it stopped is in the notice below it,
          and a call that failed on the way is in the steps: a card that opened
          by itself listed such calls as problems after runs that had finished.
          Only work that was not offered at all opens it, because the user has to
          change the mode for that. */}
      <details open={notOffered.length > 0} className="group">
        <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 group-open:px-3 group-open:py-2.5 group-open:text-[length:calc(var(--ui-font-base)*0.84375)] group-open:text-foreground pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 transition-transform duration-200 group-open:rotate-90"
          />
          <span
            className="min-w-0 truncate font-medium group-open:font-semibold"
            // Where this record comes from, on hover rather than on the row.
            title={t('common:coworkOrigins.subtitle')}
          >
            {t('common:coworkOrigins.title')}
          </span>
          {/* What happened in numbers rather than a status the run already
              showed: the files it wrote, the checks it ran, and the one that
              failed. */}
          <span data-testid="cowork-run-counts" className="min-w-0 truncate">
            {[
              resultLocation.paths.length > 0
                ? t('common:coworkOrigins.files', { count: resultLocation.paths.length })
                : null,
              outcome.checks.length > 0
                ? t('common:coworkOrigins.checks', { count: outcome.checks.length })
                : null,
              verification.failures.length > 0 ? failureText(t, verification.failures[0]) : null,
            ]
              .filter(Boolean)
              .map((part) => ` · ${part}`)
              .join('')}
            <span data-testid="cowork-run-status" className="sr-only">
              {statusLabel(t, outcome.status)}
            </span>
          </span>
          <span className="sr-only">{t('common:coworkOrigins.subtitle')}</span>
        </summary>
        <h3 className="sr-only">{t('common:coworkOrigins.title')}</h3>

        <div className="flex flex-col [&>div]:gap-1.5 [&>div]:border-t [&>div]:border-dashed [&>div]:border-border [&>div]:px-3 [&>div]:py-2.5">
          {notOffered.length > 0 ? (
            <div className="flex flex-col">
              {notOffered.map((item) => (
                <p key={`${item.tool} ${item.target}`} className="break-words text-foreground">
                  {t('results:unresolved.refusedReadOnly', {
                    tool: item.tool,
                    target: item.target,
                  })}
                </p>
              ))}
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            {nothingFound ? (
              <p className="text-fg-2">
                {t('common:coworkOrigins.nothing')}
              </p>
            ) : (
              <>
                {changes.janAuthored.map((written) =>
                  group(
                    t(
                      `common:coworkOrigins.janWrites.${written.destination satisfies ChangeDestination}`
                    ),
                    written.paths,
                    written.destination === 'external'
                  )
                )}
                {group(
                  t('common:coworkOrigins.overExisting'),
                  changes.janWritesOverExisting
                )}
                {outcome.stopReason ? (
                  <p className="text-fg-2">{t('results:kept')}</p>
                ) : null}
              </>
            )}
          </div>

          {outcome.checks.length > 0 ? (
            <RunChecks checks={outcome.checks} verification={verification} />
          ) : null}

          {actions.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap gap-1.5">{actions}</div>
              {offersRetry ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('results:actions.retryNote')}
                </p>
              ) : null}
            </div>
          ) : null}

          <RunDetails
            outcome={outcome}
            verification={verification}
            browserChecks={props.browserChecks}
          />
        </div>
      </details>
    </section>
  )
}

type Outcome = ReturnType<typeof deriveRunOutcome>
type Verification = ReturnType<typeof summarizeVerification>

/** What was checked: findings up front, then the verification lines. */
function RunChecks({
  checks,
  verification,
}: {
  checks: Outcome['checks']
  verification: Verification
}) {
  const { t } = useTranslation()
  // A check that passed is evidence; one that did not is a finding. Only the
  // finding stays up front, the passes sit under Details.
  const attentionChecks = checks.filter((c) => checkVerdict(c) !== 'passed')
  return (
    <div className="flex flex-col gap-1" data-testid="cowork-run-checks">
      <SectionHeading text={t('results:sections.checked')} />
      {/* Anything that did not pass stays in view. */}
      {attentionChecks.length > 0 ? (
        <CheckList className="flex flex-col" checks={attentionChecks} />
      ) : null}
      <ul
        className="flex flex-col gap-0.5 text-xs text-muted-foreground"
        data-testid="cowork-verification-summary"
      >
        {verificationLines(t, verification).map((line) => (
          <li key={line.key} className="break-words">
            {line.text}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Where it ran, the baseline, passed checks, browser evidence and claims. */
function RunDetails({
  outcome,
  verification,
  browserChecks,
}: {
  outcome: Outcome
  verification: Verification
  browserChecks: CoworkRunSummaryProps['browserChecks']
}) {
  const { t } = useTranslation()
  const { changes, resultLocation } = outcome
  const passedChecks = outcome.checks.filter(
    (c) => checkVerdict(c) === 'passed'
  )
  return (
    <div className="flex flex-col">
      <details data-testid="cowork-run-details" className="group/details">
        <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden
            className="size-3.5 shrink-0 transition-transform duration-200 group-open/details:rotate-90"
          />
          {t('results:sections.details')}
        </summary>
        <div className="flex flex-col gap-2 pt-1.5">
          {resultLocation.treeKind === 'worktree' && resultLocation.tree ? (
            // Named, because "in the worktree" is true of a specific one
            // and the reader has to be able to go and look at it.
            <p className="break-all font-mono text-xs text-fg-2">
              {t('common:coworkOrigins.inTree', {
                tree: resultLocation.tree,
              })}
            </p>
          ) : null}
          {resultLocation.destination ? (
            <p className="text-fg-2">
              {locationText(t, resultLocation.treeKind)}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {t(`common:coworkOrigins.baseline.${changes.baseline}`)}
          </p>
          {passedChecks.length > 0 ? (
            <CheckList className="flex flex-col" checks={passedChecks} />
          ) : null}
          {verification.otherCommands > 0 ? (
            <p
              className="text-muted-foreground"
              data-testid="cowork-other-commands"
            >
              {t('results:checks.otherCommands', {
                count: verification.otherCommands,
              })}
            </p>
          ) : null}
          {browserChecks && browserChecks.length > 0 ? (
            <div className="flex flex-col gap-1" data-testid="cowork-browser-checks">
              <span className="text-fg-2">{t('common:browserVerify.inSummary')}</span>
              <BrowserVerifyEvidence report={browserChecks[0]} />
            </div>
          ) : null}
          {outcome.claims.length > 0 ? (
            <div className="flex flex-col gap-0.5">
              <span className="text-fg-2">
                {t('results:checks.claimsTitle')}
              </span>
              <ul className="flex flex-col gap-0.5">
                {outcome.claims.map((claim) => (
                  <li key={claim.text} className="italic text-fg-2">
                    “{claim.text}”
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </details>
    </div>
  )
}
