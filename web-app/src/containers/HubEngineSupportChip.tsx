import { CircleAlert, TriangleAlert } from 'lucide-react'
import { Chip } from '@/components/ui/chip'
import { useTranslation } from '@/i18n/react-i18next-compat'
import type { HuggingFaceModel } from '@/lib/huggingface'
import { LLAMA_CPP_ARCHITECTURES_TAG } from '@/lib/llamaArchitectures.generated'
import { hubEngineSupport } from '@/lib/unsupportedArchitecture'

/**
 * Says before a download when the bundled engine cannot load a Hub listing,
 * or may not. Renders nothing for a model it expects to run.
 */
export function HubEngineSupportChip({ model }: { model: HuggingFaceModel }) {
  const { t } = useTranslation()
  const support = hubEngineSupport(model)
  if (support.kind === 'supported') return null
  if (support.kind === 'unsupported') {
    return (
      <Chip
        tone="err"
        className="text-destructive"
        title={t('sweep:hub.engineUnsupportedTitle', {
          architecture: support.architecture,
          tag: LLAMA_CPP_ARCHITECTURES_TAG,
        })}
      >
        <CircleAlert />{' '}
        {t('sweep:hub.engineUnsupported', { architecture: support.architecture })}
      </Chip>
    )
  }
  return (
    <Chip
      tone="warn"
      title={t(`sweep:hub.engineMayNotWorkReason.${support.reason}`, {
        task: model.pipelineTag ?? '',
      })}
    >
      <TriangleAlert /> {t('sweep:hub.engineMayNotWork')}
    </Chip>
  )
}
