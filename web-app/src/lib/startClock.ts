/** Vietnamese is shipped as `vn`, which no clock knows. */
const localeOf = (language: string | undefined) => (language === 'vn' ? 'vi' : language || undefined)

export type ClockParts = {
  /** "5:46", in the reader's own way of writing it. */
  time: string
  /** "PM" where the day is counted twice twelve; empty where it is not. */
  period: string
  /** "Wed, Dec 30" */
  date: string
  iso: string
}

/** The time and date as the start page of the browser shows them. */
export function clockParts(at: number, language: string | undefined): ClockParts {
  const when = new Date(at)
  const write = (options: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat(localeOf(language), options)
    } catch {
      return new Intl.DateTimeFormat(undefined, options)
    }
  }
  const parts = write({ hour: 'numeric', minute: '2-digit' }).formatToParts(when)
  const period = parts.find((p) => p.type === 'dayPeriod')?.value ?? ''
  return {
    time: parts
      .filter((p) => p.type !== 'dayPeriod')
      .map((p) => p.value)
      .join('')
      .trim(),
    period,
    date: write({ weekday: 'short', month: 'short', day: 'numeric' }).format(when),
    iso: when.toISOString(),
  }
}

/** How long until the minute changes; a little more, so it has changed by then. */
export const msToNextMinute = (at: number): number => 60_000 - (at % 60_000) + 20
