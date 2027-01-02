import type { RunOutcome, UnresolvedItem } from '@/lib/coworkRunOutcome'

type Refused = Extract<UnresolvedItem, { kind: 'refused' }>

/**
 * The calls the summary card has to speak of: changes that were not offered
 * because the turn was read-only, which only the user can alter.
 *
 * The run outcome keeps every attempt that failed, for the next run. They are
 * nothing to show at its end: looking for a file that is not there, or a call
 * that was put wrongly and then done another way, is how the work goes. Each is
 * in the steps, and why a run stopped is in the notice below it.
 */
export function notOfferedForSummary(
  outcome: Pick<RunOutcome, 'unresolved'>,
  max = 3
): Refused[] {
  const seen = new Map<string, Refused>()
  for (const item of outcome.unresolved) {
    if (item.kind === 'refused' && item.readOnly) {
      seen.set(`${item.tool}:${item.target}`, item)
    }
  }
  return [...seen.values()].slice(-max)
}
