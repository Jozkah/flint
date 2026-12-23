import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'

interface DefaultEmbeddingModelState {
  /**
   * The chosen model by provider. No entry: nothing was ever chosen, so the
   * only installed model may be taken. `''`: the user cleared the choice, so
   * it is left alone (the llama.cpp extension reads this too).
   */
  defaultByProvider: Record<string, string>
  setDefault: (provider: string, modelId: string) => void
  clearDefault: (provider: string) => void
  getDefault: (provider: string) => string | undefined
}

export const useDefaultEmbeddingModel = create<DefaultEmbeddingModelState>()(
  persist(
    (set, get) => ({
      defaultByProvider: {},
      setDefault: (provider, modelId) =>
        set((state) => ({
          defaultByProvider: {
            ...state.defaultByProvider,
            [provider]: modelId,
          },
        })),
      clearDefault: (provider) =>
        set((state) => {
          const next = { ...state.defaultByProvider }
          delete next[provider]
          return { defaultByProvider: next }
        }),
      getDefault: (provider) => get().defaultByProvider[provider],
    }),
    {
      name: localStorageKey.defaultEmbeddingModel,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
    }
  )
)
