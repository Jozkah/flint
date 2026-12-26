import { useCallback } from 'react'
import type { MutableRefObject } from 'react'
import type { ServiceHub } from '@/services'
import type { useConversationModel } from '@/hooks/useConversationPane'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useThreads } from '@/hooks/useThreads'
import { growContext } from '@/lib/growContext'
import { stampContextErrorOnThread } from '@/lib/chat/threadHelpers'
import { OUT_OF_CONTEXT_SIZE } from '@/utils/error'

/**
 * The context banner's "Increase Context Size": steps the model's window up,
 * reloads it, and goes on with the reply that stopped.
 */
export function useContextSizeIncrease({
  threadId,
  selectedModel,
  selectedProvider,
  getProviderByName,
  serviceHub,
  handleGoOn,
  regenerateTimerRef,
  setContextLimitError,
  setGrowingContext,
}: {
  threadId: string
  selectedModel: ReturnType<typeof useConversationModel>['selectedModel']
  selectedProvider: string
  getProviderByName: ReturnType<typeof useModelProvider.getState>['getProviderByName']
  serviceHub: ServiceHub
  handleGoOn: () => void
  regenerateTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>
  setContextLimitError: (error: Error | null) => void
  setGrowingContext: (growing: boolean) => void
}) {
  return useCallback(async () => {
    if (!selectedModel || !getProviderByName(selectedProvider)) return

    const grown = await growContext({
      modelId: selectedModel.id,
      providerId: selectedProvider,
      serviceHub,
    })
    if (!grown) {
      stampContextErrorOnThread(threadId)
      setContextLimitError(new Error(OUT_OF_CONTEXT_SIZE))
      return
    }

    // Says "Growing the Mind…" under the reply that stopped while it waits.
    setGrowingContext(true)

    if (regenerateTimerRef.current) clearTimeout(regenerateTimerRef.current)
    regenerateTimerRef.current = setTimeout(() => {
      regenerateTimerRef.current = null
      // Deleted in the meantime.
      if (!useThreads.getState().threads[threadId]) return
      handleGoOn()
    }, 1000)
    // The refs and state setters it also reads are stable, as they were when
    // this lived in the component.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedModel,
    selectedProvider,
    getProviderByName,
    serviceHub,
    handleGoOn,
    threadId,
  ])
}
