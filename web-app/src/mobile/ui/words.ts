// Words the desktop's Studio uses too, in the phone's own language.
import { formatDuration } from '@/lib/time'
import { t } from '../i18n'

const PHASES = ['queued', 'encoding', 'sampling', 'decoding', 'saving']

export const phaseLabel = (phase: string) => t(`studio.phase.${PHASES.includes(phase) ? phase : 'working'}`)

/** `3s`, `1m 20s`: how long a generation took. */
export const durationText = (ms: number) =>
  formatDuration(ms, {
    style: 'words',
    t: (key, options) => t(key.replace('common:', ''), options as { count: number }),
    largest: 'minute',
  })
