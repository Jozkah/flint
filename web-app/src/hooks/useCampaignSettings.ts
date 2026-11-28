import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import { backendStorage } from '@/lib/backendStorage'
import {
  CAMPAIGN_DEFAULT_MAX_PARALLEL,
  clampCampaignParallel,
} from '@/lib/campaignModel'

/**
 * Settings for Campaigns (docs/CAMPAIGNS.md).
 *
 * `maxParallel` is how many campaign tasks may run at once. It is read each
 * time the scheduler decides, so changing it applies to a running campaign
 * without a restart. Free split panes still cap the effective value.
 */
type CampaignSettingsState = {
  maxParallel: number
  setMaxParallel: (value: number) => void
  /**
   * The model a new campaign's tasks run on (`provider/id`), or empty for the
   * coordinator's own. Kept on the campaign when it is planned, so changing
   * it applies to the next campaign.
   */
  taskModel: string
  setTaskModel: (value: string) => void
}

const stringOr = (value: unknown): string =>
  typeof value === 'string' ? value : ''

export const useCampaignSettings = create<CampaignSettingsState>()(
  persist(
    (set) => ({
      maxParallel: CAMPAIGN_DEFAULT_MAX_PARALLEL,
      setMaxParallel: (value) =>
        set({ maxParallel: clampCampaignParallel(value) }),
      taskModel: '',
      setTaskModel: (taskModel) => set({ taskModel }),
    }),
    {
      name: localStorageKey.campaignSettings,
      storage: createJSONStorage(() => backendStorage),
      skipHydration: true,
      partialize: (state) => ({
        maxParallel: state.maxParallel,
        taskModel: state.taskModel,
      }),
      // A hand-edited or older blob never lifts the value out of range.
      merge: (persisted, current) => ({
        ...current,
        maxParallel: clampCampaignParallel(
          (persisted as { maxParallel?: unknown } | undefined)?.maxParallel
        ),
        taskModel: stringOr(
          (persisted as { taskModel?: unknown } | undefined)?.taskModel
        ),
      }),
    }
  )
)
