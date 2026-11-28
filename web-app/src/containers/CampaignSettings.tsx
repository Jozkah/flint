import { Card, CardItem } from '@/containers/Card'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useCampaignSettings } from '@/hooks/useCampaignSettings'
import { useModelProvider } from '@/hooks/useModelProvider'
import { ACP_PROVIDER } from '@/lib/acp/acpAgents'
import {
  CAMPAIGN_MAX_PARALLEL_CAP,
  CAMPAIGN_MIN_PARALLEL,
} from '@/lib/campaignModel'

const OPTIONS = Array.from(
  { length: CAMPAIGN_MAX_PARALLEL_CAP - CAMPAIGN_MIN_PARALLEL + 1 },
  (_, i) => CAMPAIGN_MIN_PARALLEL + i
)

/**
 * Campaigns (docs/CAMPAIGNS.md): how many tasks may run at once. Read each
 * time the scheduler decides, so a change applies to a running campaign.
 * Free split panes still cap the effective value.
 */
export function CampaignSettings() {
  const { t } = useTranslation()
  return (
    <Card title={t('settings:campaigns.title')}>
      <CampaignParallelSetting />
      <CampaignTaskModelSetting />
    </Card>
  )
}

/** The parallel-tasks row alone, for a page that groups it with other runs. */
export function CampaignParallelSetting() {
  const { t } = useTranslation()
  const maxParallel = useCampaignSettings((s) => s.maxParallel)
  const setMaxParallel = useCampaignSettings((s) => s.setMaxParallel)
  const label = t('settings:campaigns.maxParallel')
  return (
      <CardItem
        anchor="settings-campaigns-max-parallel"
        title={label}
        description={t('settings:campaigns.maxParallelDesc')}
        actions={
          <select
            aria-label={label}
            data-testid="campaign-max-parallel"
            value={maxParallel}
            onChange={(e) => setMaxParallel(Number(e.target.value))}
            className="h-8 rounded-md border border-input bg-card px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        }
      />
  )
}

/** Stable, so the store selector does not return a new array every render. */
const NO_AGENTS: Model[] = []

const SELECT_CLASS =
  'h-8 max-w-56 rounded-md border border-input bg-card px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring'

/**
 * What campaign tasks run on: the campaign's own model, or an external agent
 * (Settings > Model Providers > Agents). The coordinator plans and the
 * verifier checks on the campaign's model either way; an agent cannot call
 * Flint's campaign tools, but it can work a task in its worktree.
 */
export function CampaignTaskModelSetting() {
  const { t } = useTranslation()
  const taskModel = useCampaignSettings((s) => s.taskModel)
  const setTaskModel = useCampaignSettings((s) => s.setTaskModel)
  const agents = useModelProvider(
    (s) => s.providers.find((p) => p.provider === ACP_PROVIDER)?.models ?? NO_AGENTS
  )
  const options = agents.map((a) => ({
    value: `${ACP_PROVIDER}/${a.id}`,
    label: a.displayName || a.name || a.id,
  }))
  // A removed agent falls back to the campaign's model, here and when a task starts.
  const value = options.some((o) => o.value === taskModel) ? taskModel : ''
  const label = t('settings:campaigns.taskModel')
  return (
    <CardItem
      anchor="settings-campaigns-task-model"
      title={label}
      description={t('settings:campaigns.taskModelDesc')}
      actions={
        <select
          aria-label={label}
          data-testid="campaign-task-model"
          value={value}
          onChange={(e) => setTaskModel(e.target.value)}
          className={SELECT_CLASS}
        >
          <option value="">{t('settings:campaigns.taskModelSame')}</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      }
    />
  )
}
