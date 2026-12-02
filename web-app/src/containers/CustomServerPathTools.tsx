import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { RenderMarkdown } from '@/containers/RenderMarkdown'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { errorText } from '@/lib/errorText'
import { isPlatformTauri, isServedByFlint } from '@/lib/platform/utils'
import { checkCustomServer, type CustomServerCheck } from '@/services/customServer'

type Result =
  | { kind: 'ok'; check: CustomServerCheck }
  | { kind: 'error'; message: string }

/**
 * Browse and Check for the engine's "Custom llama-server" setting: pick the
 * binary with a file dialog instead of typing its path, and see which
 * llama.cpp build it is and which GPUs it finds before the engine switches to
 * it. Desktop only, like the setting itself.
 */
export function CustomServerPathTools({
  value,
  onPick,
}: {
  value: string
  onPick: (path: string) => void
}) {
  const { t } = useTranslation()
  const serviceHub = useServiceHub()
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [checkedPath, setCheckedPath] = useState('')

  if (!isPlatformTauri() || isServedByFlint()) return null

  const path = value.trim()

  const browse = async () => {
    const picked = await serviceHub.dialog().open({ multiple: false })
    if (typeof picked === 'string' && picked) {
      setResult(null)
      onPick(picked)
    }
  }

  const check = async () => {
    setChecking(true)
    setResult(null)
    setCheckedPath(path)
    try {
      setResult({ kind: 'ok', check: await checkCustomServer(path) })
    } catch (e) {
      setResult({ kind: 'error', message: errorText(e) })
    } finally {
      setChecking(false)
    }
  }

  // A result belongs to the path it was run on.
  const shown = result && checkedPath === path ? result : null

  return (
    <div className="mt-2 space-y-2" data-testid="custom-server-tools">
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void browse()}
          data-testid="custom-server-browse"
        >
          {t('engineSettings:_ui.customServerBrowse')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!path || checking}
          onClick={() => void check()}
          data-testid="custom-server-check"
        >
          {checking
            ? t('engineSettings:_ui.customServerChecking')
            : t('engineSettings:_ui.customServerCheck')}
        </Button>
      </div>
      {shown?.kind === 'ok' && (
        <div
          className="space-y-0.5 text-xs text-foreground"
          data-testid="custom-server-result"
          role="status"
        >
          <p>
            {t('engineSettings:_ui.customServerVersion', {
              build: shown.check.buildNumber ?? '?',
              commit: shown.check.commit ?? '?',
            })}
            {shown.check.builtWith ? ` · ${shown.check.builtWith}` : ''}
          </p>
          <p className="text-muted-foreground">
            {shown.check.devices.length > 0
              ? t('engineSettings:_ui.customServerDevices', {
                  devices: shown.check.devices
                    .map((d) => `${d.id} ${d.name}`)
                    .join(', '),
                })
              : shown.check.devicesError
                ? shown.check.devicesError
                : t('engineSettings:_ui.customServerNoDevices')}
          </p>
        </div>
      )}
      {shown?.kind === 'error' && (
        <p
          className="text-xs text-destructive"
          data-testid="custom-server-error"
          role="alert"
        >
          {shown.message}
        </p>
      )}
      <RenderMarkdown
        className="text-xs ![>p]:text-muted-foreground"
        content={t('engineSettings:_ui.customServerAmdHint')}
        components={{
          a: ({ ...props }) => (
            <a
              {...props}
              className="text-acc-text underline-offset-4 hover:underline"
              target="_blank"
              rel="noopener noreferrer"
            />
          ),
          p: ({ ...props }) => <p {...props} className="mb-0!" />,
        }}
      />
    </div>
  )
}
