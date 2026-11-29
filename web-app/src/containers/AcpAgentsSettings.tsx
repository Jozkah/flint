import { useId, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { toast } from 'sonner'
import { Card, CardItem } from '@/containers/Card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { STICKY_DIALOG_FOOTER } from '@/containers/dialogs/dialogLayout'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useModelProvider } from '@/hooks/useModelProvider'
import {
  ACP_PROVIDER,
  agentIdFor,
  deleteAcpAgent,
  draftFromModel,
  formatArgs,
  formatEnv,
  modelFromDraft,
  parseArgs,
  parseEnv,
  rememberAcpReport,
  saveAcpAgent,
  type AcpAgentDraft,
  type AcpReport,
} from '@/lib/acp/acpAgents'
import { agentConfigOf } from '@/lib/acp/acpStream'

type Form = {
  name: string
  command: string
  args: string
  env: string
  cwd: string
  flintTools: boolean
  model: string
}

const EMPTY: Form = {
  name: '',
  command: '',
  args: '',
  env: '',
  cwd: '',
  flintTools: false,
  model: '',
}

/** Stable, so the store selector does not return a new array every render. */
const NO_AGENTS: Model[] = []

function formOf(model: Model): Form {
  const d = draftFromModel(model)
  return {
    name: d.name,
    command: d.command,
    args: formatArgs(d.args),
    env: formatEnv(d.env),
    cwd: d.cwd ?? '',
    flintTools: d.flintTools ?? false,
    model: d.model ?? '',
  }
}

/**
 * Settings > Model Providers > Agents: the external agents (Claude Code,
 * OpenCode, any program that speaks the Agent Client Protocol) that can
 * answer in place of a model.
 */
export function AcpAgentsSettings() {
  const { t } = useTranslation()
  const agents = useModelProvider(
    (s) => s.providers.find((p) => p.provider === ACP_PROVIDER)?.models ?? NO_AGENTS
  )
  const [editing, setEditing] = useState<Model | 'new' | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)
  const [testing, setTesting] = useState<string | null>(null)
  const [models, setModels] = useState<AcpModelChoice[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const fieldId = useId()

  const open = (target: Model | 'new') => {
    setForm(target === 'new' ? EMPTY : formOf(target))
    setModels(target === 'new' ? [] : (target.acp?.availableModels ?? []))
    setEditing(target)
  }

  const draftOf = (f: Form, id: string): AcpAgentDraft => ({
    id,
    name: f.name,
    command: f.command,
    args: parseArgs(f.args),
    env: parseEnv(f.env),
    cwd: f.cwd,
    flintTools: f.flintTools,
    model: f.model,
  })

  /** Start the agent as the form describes it and list the models it offers. */
  const loadModels = async () => {
    if (!form.command.trim()) return
    setLoadingModels(true)
    try {
      const draft = draftOf(form, 'draft')
      const report = await invoke<AcpReport>('acp_probe', {
        agent: agentConfigOf({ ...draft, model: undefined }),
        cwd: draft.cwd?.trim() || null,
      })
      setModels(report.models ?? [])
    } catch (error) {
      toast.error(t('providers:acp.testFailed'), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setLoadingModels(false)
    }
  }

  const save = () => {
    if (!editing || !form.name.trim() || !form.command.trim()) return
    const previous = editing === 'new' ? undefined : editing
    const id =
      previous?.id ??
      agentIdFor(
        form.name,
        agents.map((a) => a.id)
      )
    const saved = modelFromDraft(draftOf(form, id), previous)
    if (models.length && saved.acp) saved.acp.availableModels = models
    saveAcpAgent(saved)
    setEditing(null)
  }

  const test = async (model: Model) => {
    if (!model.acp) return
    setTesting(model.id)
    try {
      const report = await invoke<AcpReport>('acp_probe', {
        agent: agentConfigOf(model.acp),
        cwd: model.acp.cwd ?? null,
      })
      rememberAcpReport(model.id, report)
      if (report.modelNotice) {
        toast.warning(report.modelNotice)
      } else {
        toast.success(
          t('providers:acp.testOk', {
            agent: report.agentName || model.name || model.id,
          })
        )
      }
    } catch (error) {
      toast.error(t('providers:acp.testFailed'), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setTesting(null)
    }
  }

  return (
    <>
      <Card
        title={t('providers:acp.title')}
        description={t('providers:acp.description')}
        aside={
          <Button size="sm" variant="outline" onClick={() => open('new')}>
            {t('providers:acp.add')}
          </Button>
        }
        anchor="settings-model-providers-acp-agents"
      >
        {agents.length === 0 && (
          <CardItem
            title={t('providers:acp.emptyTitle')}
            description={t('providers:acp.emptyDescription')}
            wrapDescription
          />
        )}
        {agents.map((agent) => (
          <CardItem
            key={agent.id}
            title={agent.displayName || agent.name || agent.id}
            description={[agent.acp?.command, ...(agent.acp?.args ?? [])].join(' ')}
            actions={
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={testing !== null}
                  onClick={() => void test(agent)}
                >
                  {testing === agent.id
                    ? t('providers:acp.testing')
                    : t('providers:acp.test')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => open(agent)}>
                  {t('common:edit')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => deleteAcpAgent(agent.id)}
                >
                  {t('common:delete')}
                </Button>
              </div>
            }
          />
        ))}
      </Card>

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {editing === 'new' ? t('providers:acp.add') : t('providers:acp.edit')}
            </DialogTitle>
            <DialogDescription>{t('providers:acp.dialogDescription')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-name`}>{t('providers:acp.name')}</Label>
              <Input
                id={`${fieldId}-name`}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={t('providers:acp.namePlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-command`}>{t('providers:acp.command')}</Label>
              <Input
                id={`${fieldId}-command`}
                className="font-mono"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
                placeholder={t('providers:acp.commandPlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-args`}>{t('providers:acp.args')}</Label>
              <Input
                id={`${fieldId}-args`}
                className="font-mono"
                value={form.args}
                onChange={(e) => setForm({ ...form, args: e.target.value })}
                placeholder={t('providers:acp.argsPlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-env`}>{t('providers:acp.env')}</Label>
              <Textarea
                id={`${fieldId}-env`}
                className="font-mono"
                rows={3}
                value={form.env}
                onChange={(e) => setForm({ ...form, env: e.target.value })}
                placeholder={t('providers:acp.envPlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-cwd`}>{t('providers:acp.cwd')}</Label>
              <Input
                id={`${fieldId}-cwd`}
                className="font-mono"
                value={form.cwd}
                onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                placeholder={t('providers:acp.cwdPlaceholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-model`}>{t('providers:acp.model')}</Label>
              <div className="flex gap-2">
                <Input
                  id={`${fieldId}-model`}
                  className="font-mono"
                  list={`${fieldId}-model-list`}
                  value={form.model}
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                  placeholder={t('providers:acp.modelPlaceholder')}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!form.command.trim() || loadingModels}
                  onClick={() => void loadModels()}
                >
                  {loadingModels ? t('providers:acp.testing') : t('providers:acp.loadModels')}
                </Button>
              </div>
              <datalist id={`${fieldId}-model-list`}>
                {models.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.name}
                  </option>
                ))}
              </datalist>
              <p className="text-xs text-muted-foreground">{t('providers:acp.modelHelp')}</p>
            </div>
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <Label htmlFor={`${fieldId}-flint-tools`}>{t('providers:acp.flintTools')}</Label>
                <p className="text-xs text-muted-foreground">
                  {t('providers:acp.flintToolsHelp')}
                </p>
              </div>
              <Switch
                id={`${fieldId}-flint-tools`}
                checked={form.flintTools}
                onCheckedChange={(flintTools) => setForm({ ...form, flintTools })}
              />
            </div>
          </div>
          <DialogFooter className={STICKY_DIALOG_FOOTER}>
            <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
              {t('common:cancel')}
            </Button>
            <Button
              size="sm"
              disabled={!form.name.trim() || !form.command.trim()}
              onClick={save}
            >
              {t('common:save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
