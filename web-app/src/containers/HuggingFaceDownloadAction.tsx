import { confirmUnsupportedArchitecture } from '@/lib/unsupportedArchitecture'
import { useNavigate } from '@tanstack/react-router'
import {
  Check,
  Download,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { DownloadProgress } from '@/components/ui/download-progress'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { route } from '@/constants/routes'
import {
  cancelHuggingFaceBundle,
  pauseHuggingFaceBundle,
  resolveBundleId,
  resumeHuggingFaceBundle,
  retryHuggingFaceBundle,
  startHuggingFaceBundle,
  useHuggingFaceDownloads,
} from '@/hooks/useHuggingFaceDownloads'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useServiceHub } from '@/hooks/useServiceHub'
import {
  formatModelBytes,
  isMlxRuntimeFile,
  mlxModelId,
  modelIdForGroup,
  type HuggingFaceFile,
  type HuggingFaceFileGroup,
} from '@/lib/huggingface'
import {
  hasHuggingFaceUpdate,
} from '@/lib/huggingfaceRegistry'
import { cn } from '@/lib/utils'
import { listedModelId, modelIdKey } from '@/lib/modelIdPath'
import { formatEta, secondsRemaining } from '@/lib/downloadSpeed'
import { mlxFinish, startGgufBundle } from '@/lib/huggingfaceStart'
import { RetryCountdown } from '@/containers/RetryCountdown'

export type HuggingFaceDownloadActionProps = {
  repo: string
  revision?: string | null
  group?: HuggingFaceFileGroup
  groups?: HuggingFaceFileGroup[]
  files?: HuggingFaceFile[]
  format?: 'gguf' | 'mlx'
  /** The GGUF architecture the Hub listing reported, if any. */
  architecture?: string | null
  compact?: boolean
  className?: string
}

export function HuggingFaceDownloadAction({
  repo,
  revision,
  group,
  groups = [],
  files = [],
  format = 'gguf',
  architecture,
  compact = false,
  className,
}: HuggingFaceDownloadActionProps) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const token = useGeneralSetting((state) => state.huggingfaceToken)
  const serviceHub = useServiceHub()
  const providers = useModelProvider((state) => state.providers)

  const modelId = format === 'mlx'
    ? mlxModelId(repo)
    : group
      ? modelIdForGroup(repo, group)
      : repo
  const providerName = format === 'mlx' ? 'mlx' : 'llamacpp'
  const provider = providers.find((candidate) => candidate.provider === providerName)
  // The provider lists a downloaded model by its folder, which on Windows is
  // written with backslashes: compare and navigate by the id it lists.
  const listedId = listedModelId(provider?.models, modelId)
  const installed = Boolean(
    provider?.models.some((model) => modelIdKey(model.id) === modelIdKey(modelId))
  )
  const updateAvailable = installed && hasHuggingFaceUpdate(modelId, revision)
  const bundleId = `hf:${providerName}:${modelId}`
  // A start that joined another row downloading the same files shows that row.
  const taskId = useHuggingFaceDownloads((state) => resolveBundleId(state, bundleId))
  const task = useHuggingFaceDownloads((state) => state.tasks[taskId])

  // Let the bar land on "Ready" for a moment before the row turns to Installed.
  const inProgress = Boolean(
    task && ['downloading', 'queued', 'verifying', 'importing'].includes(task.status)
  )
  const wasInProgress = useRef(false)
  const [holdReady, setHoldReady] = useState(false)
  useEffect(() => {
    if (inProgress) {
      wasInProgress.current = true
      setHoldReady(false)
      return
    }
    if (!wasInProgress.current) return
    wasInProgress.current = false
    if (task?.status !== 'complete' && !installed) return
    setHoldReady(true)
    const id = setTimeout(() => setHoldReady(false), 1600)
    return () => clearTimeout(id)
  }, [inProgress, task?.status, installed])

  const useModel = () => {
    navigate({
      to: route.home,
      search: { threadModel: { id: listedId, provider: providerName } },
    })
  }

  const start = async () => {
    try {
      if (format === 'mlx') {
        const runtimeFiles = files.filter(isMlxRuntimeFile)
        if (!runtimeFiles.some((file) => file.name.toLowerCase().endsWith('.safetensors'))) {
          throw new Error(t('sweep:hub.noMlxSafetensors'))
        }
        const finish = {
          kind: 'mlx' as const,
          modelId,
          repo,
          revision,
          replace: updateAvailable,
        }
        await startHuggingFaceBundle({
          id: bundleId,
          repo,
          label: modelId,
          files: runtimeFiles,
          token,
          finish,
          onComplete: mlxFinish(
            finish,
            runtimeFiles.map((file) => file.name),
            serviceHub.models()
          ),
        })
        return
      }

      if (!group) throw new Error(t('sweep:hub.noVariantSelected'))
      await startGgufBundle({
        bundleId,
        repo,
        revision,
        modelId,
        group,
        groups,
        token,
        replace: updateAvailable,
        models: serviceHub.models(),
        confirmUnsupported: confirmUnsupportedArchitecture,
        knownArchitecture: architecture,
      })
    } catch (error) {
      toast.error(t('sweep:hub.downloadStartFailed'), {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (holdReady && !inProgress) {
    return (
      <div
        className={cn(
          'flex min-w-0 items-center gap-2',
          compact ? 'w-44' : 'w-56',
          className
        )}
      >
        <DownloadProgress
          className="min-w-0 flex-1"
          percent={100}
          done
          compact={compact}
          downloadingLabel={t('common:motionMedia.downloading')}
          readyLabel={t('common:motionMedia.ready')}
        />
      </div>
    )
  }

  if (task && inProgress) {
    const percent = task.progress * 100
    const eta =
      task.status === 'downloading' && task.total && task.bytesPerSecond
        ? secondsRemaining(task.downloaded, task.total, task.bytesPerSecond)
        : null
    const rate =
      task.status === 'downloading' && task.bytesPerSecond
        ? `${formatModelBytes(task.bytesPerSecond)}/s${eta !== null ? ` · ${t('hub:etaLeft', { eta: formatEta(eta) })}` : ''}`
        : undefined
    const stateLabel =
      task.status === 'importing'
        ? t('hub:downloadInstalling')
        : task.status === 'verifying'
          ? t('hub:downloadVerifying')
          : task.status === 'downloading' && task.retryAt
            ? <RetryCountdown retryAt={task.retryAt} />
            : null
    return (
      <div
        className={cn(
          'flex min-w-0 items-center gap-2',
          compact ? 'w-44' : 'w-56',
          className
        )}
      >
        <DownloadProgress
          className="min-w-0 flex-1"
          percent={percent}
          idle={task.status !== 'downloading'}
          label={
            stateLabel ? (
              <span className="truncate">{stateLabel}</span>
            ) : undefined
          }
          sizeText={
            compact
              ? task.status === 'downloading' && task.bytesPerSecond
                ? `${formatModelBytes(task.bytesPerSecond)}/s`
                : undefined
              : task.total
                ? `${formatModelBytes(task.downloaded)} / ${formatModelBytes(task.total)}`
                : undefined
          }
          rateText={rate}
          compact={compact}
          downloadingLabel={t('common:motionMedia.downloading')}
          readyLabel={t('common:motionMedia.ready')}
        />
        {task.status === 'downloading' && (
          <Button variant="ghost" size="icon" className="size-7 shrink-0" onClick={() => void pauseHuggingFaceBundle(taskId)} title={t('common:a11y.pauseDownload')}>
            <Pause className="size-3.5" />
          </Button>
        )}
      </div>
    )
  }

  if (task?.status === 'paused') {
    return (
      <div className={cn('flex items-center gap-1.5', className)}>
        <Button variant="outline" size="sm" onClick={() => void resumeHuggingFaceBundle(taskId)}>
          <Play className="size-3.5" /> {t('sweep:hub.resume')}
        </Button>
        <Button variant="ghost" size="icon" className="size-8" onClick={() => void cancelHuggingFaceBundle(taskId)} title={t('common:a11y.cancelDownload')}>
          <X className="size-3.5" />
        </Button>
      </div>
    )
  }

  if (task?.status === 'error') {
    return (
      <div className={cn('flex max-w-72 items-center gap-2', className)} title={task.error}>
        <span className="min-w-0 line-clamp-2 text-right text-xs text-destructive">
          {task.error ? t('sweep:hub.downloadFailedWith', { error: task.error }) : t('sweep:hub.downloadFailed')}
        </span>
        <Button variant="outline" size="sm" className="shrink-0" onClick={() => void retryHuggingFaceBundle(taskId)}>
          <RotateCcw className="size-3.5" /> {t('sweep:hub.retry')}
        </Button>
      </div>
    )
  }

  if (task?.status === 'complete' || (installed && !updateAvailable)) {
    return (
      <div className={cn('flex items-center gap-2', className)}>
        <span className="flex items-center gap-1 text-xs text-emerald-500">
          <Check className="size-3.5" /> {t('sweep:hub.installed')}
        </span>
        <Button size="sm" onClick={useModel}>{t('sweep:hub.newChat')}</Button>
      </div>
    )
  }

  return (
    <Button variant="outline" size="sm" onClick={() => void start()} className={className}>
      {updateAvailable ? <RefreshCw className="size-3.5" /> : <Download className="size-3.5" />}
      {updateAvailable ? t('sweep:hub.update') : t('sweep:hub.download')}
    </Button>
  )
}
