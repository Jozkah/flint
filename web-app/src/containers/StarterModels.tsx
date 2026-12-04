import { useEffect, useMemo } from 'react'
import { Sparkles } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Chip } from '@/components/ui/chip'
import { HuggingFaceDownloadAction } from '@/containers/HuggingFaceDownloadAction'
import { useFitContext } from '@/hooks/useFitContext'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useRepoFiles } from '@/hooks/useRepoFiles'
import { formatModelBytes } from '@/lib/huggingface'
import {
  fitBasis,
  fitLabel,
  fitOfGroup,
  fitTone,
  type FitContext,
} from '@/lib/huggingfaceFit'
import { isServedByFlint } from '@/lib/platform/utils'
import {
  STARTER_MODELS,
  bestStarter,
  starterGroups,
} from '@/lib/starterModels'
import { cn } from '@/lib/utils'

/**
 * "Recommended to start": a few small models a new user can download with one
 * click, each with what it is good at and whether it fits this machine. The
 * list itself lives in lib/starterModels.ts.
 */
export function StarterModels({
  className,
  live = false,
}: {
  className?: string
  /**
   * Read each repo's file list from Hugging Face (checksums, draft model).
   * Only where the page already talks to the Hub; elsewhere nothing is
   * fetched until the user clicks Download.
   */
  live?: boolean
}) {
  const { t } = useTranslation()
  const token = useGeneralSetting((state) => state.huggingfaceToken)
  const { hardware, devices } = useFitContext()
  const { filesByRepo, loadFiles } = useRepoFiles(token)

  useEffect(() => {
    if (!live) return
    for (const entry of STARTER_MODELS) void loadFiles(entry.repo).catch(() => {})
  }, [live, loadFiles])

  const context: FitContext = useMemo(
    () => ({ hardware, devices }),
    [hardware, devices]
  )
  const best = bestStarter(
    STARTER_MODELS,
    context,
    (entry) => filesByRepo[entry.repo] ?? []
  )

  if (isServedByFlint()) return null

  return (
    <section
      aria-labelledby="starter-models-heading"
      data-testid="starter-models"
      className={cn('flex flex-col gap-2', className)}
    >
      <div>
        <h2
          id="starter-models-heading"
          className="text-sm font-semibold text-foreground"
        >
          {t('hub:starter.title')}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t('hub:starter.intro')}
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {STARTER_MODELS.map((entry) => {
          const { group, groups } = starterGroups(
            entry,
            filesByRepo[entry.repo] ?? []
          )
          const fit = fitOfGroup(group, groups, context)
          const name = entry.repo.split('/').pop()?.replace(/-GGUF$/i, '')
          return (
            <article
              key={entry.id}
              data-testid={`starter-model-${entry.id}`}
              className="flex flex-col gap-2 rounded-xl border-[0.8px] border-border bg-card p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold">{name}</span>
                {best?.id === entry.id && (
                  <Chip tone="info">
                    <Sparkles /> {t('hub:starter.bestHere')}
                  </Chip>
                )}
              </div>
              <p className="text-xs leading-relaxed text-secondary-foreground">
                {t(`hub:starter.models.${entry.id}`)}
              </p>
              <div className="flex flex-wrap gap-1">
                {entry.uses.map((use) => (
                  <Chip key={use}>{t(`hub:starter.use.${use}`)}</Chip>
                ))}
              </div>
              <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="font-mono">{group.quantization}</span>
                <span className="tabular-nums">
                  {formatModelBytes(group.totalSize ?? entry.sizeBytes)}
                </span>
                {fit.verdict !== 'unknown' && (
                  <Chip tone={fitTone(fit.verdict)} dot title={fitBasis(fit)}>
                    {fitLabel(fit.verdict, t)}
                  </Chip>
                )}
              </div>
              <HuggingFaceDownloadAction
                repo={entry.repo}
                group={group}
                groups={groups}
                compact
                className="self-start"
              />
            </article>
          )
        })}
      </div>
    </section>
  )
}
