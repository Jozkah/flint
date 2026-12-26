import { Loader } from 'lucide-react'
import { RetryCountdown } from '@/containers/RetryCountdown'
import { useTranslation } from '@/i18n/react-i18next-compat'
import type { Waiting } from '@/lib/model/patientModel'

/** The model's server is being waited for: what is wrong, and when it is tried next. */
export function ConnectionWait({ wait }: { wait: Waiting }) {
  const { t } = useTranslation()
  return (
    <div className="inline-flex min-w-56 max-w-full flex-col gap-1 rounded-lg border border-border/40 bg-muted/30 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Loader className="animate-spin w-3.5 h-3.5 text-primary shrink-0" />
        {wait.until === null ? (
          <span role="status" className="font-medium text-foreground">
            {t('chat:turnRecovery.restarting')}
          </span>
        ) : (
          <RetryCountdown
            retryAt={wait.until}
            className="font-medium text-foreground tabular-nums"
          />
        )}
      </div>
      <div className="line-clamp-2 break-words text-xs text-muted-foreground">
        {wait.reason}
      </div>
    </div>
  )
}
