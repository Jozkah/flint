// The effort bar's stops, as ReasoningEffortSlider computes them.
import type { ChatDetails, EffortChoiceWire } from '@/lib/remote/protocol'
import { clampEffort, effortLabel, type EffortLevel } from '@/lib/modelEffort'
import { t } from '../i18n'

/** The bar's stops and the one shown, as ReasoningEffortSlider computes them. */
export function effortStops(e: NonNullable<ChatDetails['effort']>) {
  const levels = e.levels as EffortLevel[]
  const stops: EffortChoiceWire[] = e.canDisable ? ['off', ...levels] : levels
  const chosen: EffortChoiceWire | null =
    e.value === 'off' ? (e.canDisable ? 'off' : null) : e.value ? clampEffort(e.value as EffortLevel, levels) : null
  // A default that is none of the stops is named "Default", never a level.
  const fallback = e.recommended && levels.includes(e.recommended as EffortLevel) ? e.recommended : null
  return { stops, shown: (chosen ?? fallback) as EffortChoiceWire | null }
}

export const stopLabel = (s: EffortChoiceWire | null) =>
  s === null ? t('sheets.effortDefault') : s === 'off' ? t('common.off') : effortLabel(s as EffortLevel)
