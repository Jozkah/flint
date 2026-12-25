// The names of the effort and thinking levels. Apart from the levels themselves
// (thinkingBudget.ts, modelEffort.ts), which the phone app uses too: importing
// the desktop's translator would put every desktop string into its page.
import i18n from '@/i18n/setup'
import type { EffortLevel } from '@/lib/modelEffort'
import {
  THINKING_BUDGET_LEVELS,
  type ThinkingBudgetLevelKey,
} from '@/lib/thinkingBudget'

/** The level's name in the current language (`label` is the English fallback). */
export function thinkingBudgetLabel(key: ThinkingBudgetLevelKey): string {
  const fallback = THINKING_BUDGET_LEVELS.find((l) => l.key === key)?.label ?? key
  return i18n.t(`common:reasoningEffort.levels.${key}`, {
    defaultValue: fallback,
  })
}

/** The label the shared level list already gives this level. */
export function effortLabel(level: EffortLevel): string {
  return thinkingBudgetLabel(level)
}
