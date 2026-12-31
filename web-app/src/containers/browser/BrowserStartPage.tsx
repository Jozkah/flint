import { useEffect, useMemo, useState } from 'react'
import { FlintMark } from '@/components/shell/FlintMark'
import { StartDrawings } from './StartDrawings'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { clockParts, msToNextMinute } from '@/lib/startClock'

/**
 * What a tab shows before it is anywhere: Flint's mark, the time and the date,
 * and a few small drawings around them. It asks nothing of any site and stands
 * still; only the minute changes.
 */
export function BrowserStartPage() {
  const { i18n } = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), msToNextMinute(Date.now()))
    return () => clearTimeout(timer)
  }, [now])
  const clock = useMemo(() => clockParts(now, i18n.language), [now, i18n.language])
  return (
    <div
      data-testid="browser-start-page"
      className="relative size-full overflow-hidden bg-card [container:start/size] select-none"
    >
      <StartDrawings />
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-[2.5cqmin] text-center">
        <FlintMark className="size-[clamp(30px,13cqmin,76px)] opacity-60 grayscale dark:opacity-75" />
        <time dateTime={clock.iso} className="flex flex-col items-center gap-[1.5cqmin]">
          <span className="flex items-baseline gap-2 text-foreground">
            <span
              data-testid="start-clock"
              className="text-[length:clamp(1.75rem,14cqmin,4.75rem)] leading-tight font-light tracking-tight tabular-nums"
            >
              {clock.time}
            </span>
            {clock.period ? <span className="text-sm font-medium">{clock.period}</span> : null}
          </span>
          <span data-testid="start-date" className="text-sm tracking-[0.08em] text-muted-foreground uppercase">
            {clock.date}
          </span>
        </time>
      </div>
    </div>
  )
}
