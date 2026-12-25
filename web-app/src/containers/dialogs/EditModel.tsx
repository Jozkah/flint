import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'

import { useModelProvider } from '@/hooks/useModelProvider'
import { validateDisplayName } from '@/lib/modelDisplayName'
import { getModelDisplayName } from '@/lib/utils'
import { modelContextWindow, modelMaxOutputTokens } from '@/lib/modelLimits'
import { lookupModelsDev } from '@/lib/modelsDev'
import { Select } from '@/components/ui/select'
import { effortLabel } from '@/lib/effortLabels'
import {
  EFFORT_LEVELS,
  defaultEffort,
  effortProfile,
  isEffortLevel,
  type EffortLevel,
} from '@/lib/modelEffort'
import {
  isApiFormat,
  type ApiFormat,
  type ApiFormatSetting,
} from '@/lib/apiFormat'

/** Providers with their own wire API, which have no Chat/Responses choice. */
const NATIVE_API_PROVIDERS = new Set([
  'llamacpp',
  'mlx',
  'anthropic',
  'google',
  'gemini',
  'bedrock',
  'mistral',
  'xai',
])
import {
  Check,
  Eye,
  Globe,
  Headphones,
  LoaderCircle,
  Pencil,
  TriangleAlert,
  Video,
  Wrench,
} from 'lucide-react'
import { STICKY_DIALOG_FOOTER } from '@/containers/dialogs/dialogLayout'
import { useState, useEffect } from 'react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { toast } from 'sonner'

// No need to define our own interface, we'll use the existing Model type
type DialogEditModelProps = {
  provider: ModelProvider
  modelId?: string // Optional model ID to edit
}

export const DialogEditModel = ({
  provider,
  modelId,
}: DialogEditModelProps) => {
  const { t } = useTranslation()
  const { updateProvider } = useModelProvider()
  const [selectedModelId, setSelectedModelId] = useState<string>('')
  const [displayName, setDisplayName] = useState<string>('')
  const [originalDisplayName, setOriginalDisplayName] = useState<string>('')
  const [originalCapabilities, setOriginalCapabilities] = useState<
    Record<string, boolean>
  >({})
  const [isOpen, setIsOpen] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [capabilities, setCapabilities] = useState<Record<string, boolean>>({
    vision: false,
    tools: false,
    audio: false,
    video: false,
  })

  // Initialize with the provided model ID or the first model if available
  useEffect(() => {
    if (isOpen && !selectedModelId || !isOpen) {
      if (modelId) {
        setSelectedModelId(modelId)
      } else if (provider.models && provider.models.length > 0) {
        setSelectedModelId(provider.models[0].id)
      }
    }
  }, [modelId, isOpen, selectedModelId, provider.models])

  // Get the currently selected model
  const selectedModel = provider.models.find(
    (m: Model) => m.id === selectedModelId
  )

  // A name has to be usable before it can be saved: not blank, and not one
  // another model in this provider already answers to.
  const validation = validateDisplayName({
    raw: displayName,
    modelId: selectedModelId,
    models: provider.models,
  })

  // Helper function to convert capabilities array to object
  const capabilitiesToObject = (capabilitiesList: string[]) => ({
    vision: capabilitiesList.includes('vision'),
    tools: capabilitiesList.includes('tools'),
    audio: capabilitiesList.includes('audio'),
    video: capabilitiesList.includes('video'),
  })

  // Initialize capabilities and display name from selected model
  useEffect(() => {
    if (selectedModel) {
      const modelCapabilities = selectedModel.capabilities || []
      const capsObject = capabilitiesToObject(modelCapabilities)

      setCapabilities(capsObject)
      setOriginalCapabilities(capsObject)

      // The custom name if there is one, otherwise the model's own identifier.
      const displayNameValue = getModelDisplayName(selectedModel)
      setDisplayName(displayNameValue)
      setOriginalDisplayName(displayNameValue)
    }
  }, [selectedModel])

  const costText = (n?: number) => (typeof n === 'number' ? String(n) : '')
  const [inputCost, setInputCost] = useState('')
  const [outputCost, setOutputCost] = useState('')
  const [cachedCost, setCachedCost] = useState('')
  const [writeCost, setWriteCost] = useState('')
  useEffect(() => {
    setInputCost(costText(selectedModel?.inputCostPerMillion))
    setOutputCost(costText(selectedModel?.outputCostPerMillion))
    setCachedCost(costText(selectedModel?.cachedInputCostPerMillion))
    setWriteCost(costText(selectedModel?.cacheWriteCostPerMillion))
  }, [
    selectedModel?.id,
    selectedModel?.inputCostPerMillion,
    selectedModel?.outputCostPerMillion,
    selectedModel?.cachedInputCostPerMillion,
    selectedModel?.cacheWriteCostPerMillion,
  ])
  // Blank = unset; a non-number or negative is invalid.
  const parseCost = (s: string): number | undefined | 'bad' => {
    if (s.trim() === '') return undefined
    const n = Number(s)
    return Number.isFinite(n) && n >= 0 ? n : 'bad'
  }
  const inputParsed = parseCost(inputCost)
  const outputParsed = parseCost(outputCost)
  const cachedParsed = parseCost(cachedCost)
  const writeParsed = parseCost(writeCost)
  const costsValid =
    inputParsed !== 'bad' &&
    outputParsed !== 'bad' &&
    cachedParsed !== 'bad' &&
    writeParsed !== 'bad'
  const costsChanged =
    costsValid &&
    (inputParsed !== selectedModel?.inputCostPerMillion ||
      outputParsed !== selectedModel?.outputCostPerMillion ||
      cachedParsed !== selectedModel?.cachedInputCostPerMillion ||
      writeParsed !== selectedModel?.cacheWriteCostPerMillion)

  // Token limits. Blank = unknown; anything else must be a whole number > 0.
  const limitText = (n: number | null) => (n == null ? '' : String(n))
  const [contextText, setContextText] = useState('')
  const [outputText, setOutputText] = useState('')
  const [limitsSource, setLimitsSource] = useState<'models.dev' | undefined>()
  const [lookup, setLookup] = useState<
    | { state: 'idle' }
    | { state: 'loading' }
    | { state: 'found'; match: string }
    | { state: 'none' }
    | { state: 'failed' }
  >({ state: 'idle' })
  const storedContext = modelContextWindow(selectedModel)
  const storedOutput = modelMaxOutputTokens(selectedModel)
  useEffect(() => {
    setContextText(limitText(storedContext))
    setOutputText(limitText(storedOutput))
    setLimitsSource(selectedModel?.limitsSource)
    setLookup({ state: 'idle' })
  }, [selectedModel?.id, storedContext, storedOutput, selectedModel?.limitsSource])
  const parseLimit = (s: string): number | undefined | 'bad' => {
    if (s.trim() === '') return undefined
    const n = Number(s)
    return Number.isInteger(n) && n > 0 ? n : 'bad'
  }
  const ctxLimit = parseLimit(contextText)
  const outLimit = parseLimit(outputText)
  const limitsValid = ctxLimit !== 'bad' && outLimit !== 'bad'
  const limitsChanged =
    limitsValid &&
    (ctxLimit !== (storedContext ?? undefined) ||
      outLimit !== (storedOutput ?? undefined) ||
      limitsSource !== selectedModel?.limitsSource)

  // Typing over a models.dev value makes it the own value of the user again.
  const editLimit = (set: (v: string) => void) => (value: string) => {
    set(value)
    setLimitsSource(undefined)
    setLookup((prev) => (prev.state === 'found' ? { state: 'idle' } : prev))
  }

  // One GET of the public models.dev list; nothing about the user or their
  // models is sent. Fills only what it finds and leaves the rest as typed.
  const handleLookup = async () => {
    if (!selectedModel) return
    setLookup({ state: 'loading' })
    try {
      const match = await lookupModelsDev(provider.provider, selectedModel.id)
      if (!match) {
        setLookup({ state: 'none' })
        return
      }
      if (match.contextWindow != null) setContextText(String(match.contextWindow))
      if (match.maxOutputTokens != null) setOutputText(String(match.maxOutputTokens))
      setLimitsSource('models.dev')
      setLookup({ state: 'found', match: `${match.provider} / ${match.modelId}` })
    } catch {
      setLookup({ state: 'failed' })
    }
  }

  // API format: Automatic / Chat Completions / Responses, plus the format an
  // earlier request proved (resettable). Only OpenAI-style providers have the
  // choice; the others speak their own API.
  const showApiFormat = !NATIVE_API_PROVIDERS.has(provider.provider.toLowerCase())
  const storedApiFormat: ApiFormatSetting = isApiFormat(selectedModel?.apiFormat)
    ? selectedModel.apiFormat
    : 'auto'
  const storedDetected = isApiFormat(selectedModel?.detectedApiFormat)
    ? selectedModel.detectedApiFormat
    : undefined
  const [apiFormat, setApiFormat] = useState<ApiFormatSetting>('auto')
  const [detectedFormat, setDetectedFormat] = useState<ApiFormat | undefined>()
  useEffect(() => {
    setApiFormat(storedApiFormat)
    setDetectedFormat(storedDetected)
  }, [selectedModel?.id, storedApiFormat, storedDetected])
  const apiFormatChanged =
    showApiFormat &&
    (apiFormat !== storedApiFormat || detectedFormat !== storedDetected)
  const formatName = (f: ApiFormat) =>
    t(`providers:editModel.apiFormat.${f}`)

  // Reasoning: which efforts the model accepts (none ticked = what its family
  // is known to take) and the one sent when a chat has not picked one. Local
  // engines size their own thinking, so they have neither.
  const showReasoning = !['llamacpp', 'mlx'].includes(
    provider.provider.toLowerCase()
  )
  const storedEfforts = EFFORT_LEVELS.filter((l) =>
    selectedModel?.reasoningEfforts?.includes(l)
  )
  const storedDefault: EffortLevel | 'auto' | 'none' =
    selectedModel?.defaultEffort === 'none' ||
    isEffortLevel(selectedModel?.defaultEffort)
      ? selectedModel.defaultEffort
      : 'auto'
  const [efforts, setEfforts] = useState<EffortLevel[]>([])
  const [defaultSel, setDefaultSel] = useState<EffortLevel | 'auto' | 'none'>('auto')
  const storedEffortsKey = storedEfforts.join()
  useEffect(() => {
    setEfforts(storedEffortsKey ? (storedEffortsKey.split(',') as EffortLevel[]) : [])
    setDefaultSel(storedDefault)
  }, [selectedModel?.id, storedEffortsKey, storedDefault])
  const reasoningChanged =
    showReasoning &&
    (efforts.join() !== storedEffortsKey || defaultSel !== storedDefault)
  // The profile the model would have with the ticks as they are now.
  const draftModel = selectedModel
    ? {
        ...selectedModel,
        reasoningEfforts: efforts.length ? efforts : undefined,
        defaultEffort: undefined,
      }
    : undefined
  const profileLevels = effortProfile(provider.provider, draftModel).levels
  const automaticDefault = defaultEffort(provider.provider, draftModel)
  const toggleEffort = (level: EffortLevel) => {
    const next = efforts.includes(level)
      ? efforts.filter((l) => l !== level)
      : EFFORT_LEVELS.filter((l) => l === level || efforts.includes(l))
    setEfforts(next)
    if (isEffortLevel(defaultSel) && next.length && !next.includes(defaultSel)) {
      setDefaultSel('auto')
    }
  }

  // Update model capabilities - only update local state
  const handleCapabilityChange = (capability: string, enabled: boolean) => {
    setCapabilities((prev) => ({
      ...prev,
      [capability]: enabled,
    }))
  }

  // Handle display name change
  const handleDisplayNameChange = (newName: string) => {
    setDisplayName(newName)
  }

  // Check if there are unsaved changes
  const hasUnsavedChanges = () => {
    const nameChanged = displayName !== originalDisplayName
    const capabilitiesChanged =
      JSON.stringify(capabilities) !== JSON.stringify(originalCapabilities)
    return (
      nameChanged ||
      capabilitiesChanged ||
      costsChanged ||
      limitsChanged ||
      apiFormatChanged ||
      reasoningChanged
    )
  }

  // Handle save changes
  const handleSaveChanges = async () => {
    if (!selectedModel?.id || isLoading || !validation.ok || !costsValid || !limitsValid) return

    setIsLoading(true)
    try {
      const nameChanged = displayName !== originalDisplayName
      const capabilitiesChanged = JSON.stringify(capabilities) !== JSON.stringify(originalCapabilities)

      // Build the update object for the selected model
      const modelUpdate: Partial<Model> & { _userConfiguredCapabilities?: boolean } = {}

      if (nameChanged) {
        // `undefined` when the user typed the identifier back in: the override
        // is dropped rather than set to the model's own name.
        modelUpdate.displayName = validation.displayName
      }

      if (capabilitiesChanged) {
        modelUpdate.capabilities = Object.entries(capabilities)
          .filter(([, isEnabled]) => isEnabled)
          .map(([capName]) => capName)
        modelUpdate._userConfiguredCapabilities = true
      }

      if (costsChanged) {
        modelUpdate.inputCostPerMillion = inputParsed as number | undefined
        modelUpdate.outputCostPerMillion = outputParsed as number | undefined
        modelUpdate.cachedInputCostPerMillion = cachedParsed as number | undefined
        modelUpdate.cacheWriteCostPerMillion = writeParsed as number | undefined
      }

      if (limitsChanged) {
        modelUpdate.contextWindow = ctxLimit as number | undefined
        modelUpdate.maxOutputTokens = outLimit as number | undefined
        modelUpdate.limitsSource =
          ctxLimit === undefined && outLimit === undefined
            ? undefined
            : limitsSource
      }

      if (apiFormatChanged) {
        // Automatic is stored as no value at all, like the other optional fields.
        modelUpdate.apiFormat = apiFormat === 'auto' ? undefined : apiFormat
        modelUpdate.detectedApiFormat = detectedFormat
      }

      if (reasoningChanged) {
        modelUpdate.reasoningEfforts = efforts.length ? efforts : undefined
        modelUpdate.defaultEffort = defaultSel === 'auto' ? undefined : defaultSel
        // Picking a default again is the way back after a refusal.
        modelUpdate.reasoningRejected = undefined
      }

      // Update the model in the provider models array
      const updatedModels = provider.models.map((m: Model) =>
        m.id === selectedModelId ? { ...m, ...modelUpdate } : m
      )

      // Update the provider with the updated models
      updateProvider(provider.provider, {
        ...provider,
        models: updatedModels,
      })

      // Update original values
      if (nameChanged) setOriginalDisplayName(displayName)
      if (capabilitiesChanged) setOriginalCapabilities(capabilities)

      // Show success toast and close dialog
      toast.success(t('sweep:editModel.updated'))
      setIsOpen(false)
    } catch (error) {
      console.error('Failed to update model:', error)
      toast.error(t('sweep:editModel.updateFailed'))
    } finally {
      setIsLoading(false)
    }
  }

  if (!selectedModel) {
    return null
  }

  // Handle dialog close - reset to original values if not saved
  const handleDialogChange = (open: boolean) => {
    if (!open && hasUnsavedChanges()) {
      // Reset to original values when closing without saving
      setDisplayName(originalDisplayName)
      setCapabilities(originalCapabilities)
      setInputCost(costText(selectedModel?.inputCostPerMillion))
      setOutputCost(costText(selectedModel?.outputCostPerMillion))
      setCachedCost(costText(selectedModel?.cachedInputCostPerMillion))
      setWriteCost(costText(selectedModel?.cacheWriteCostPerMillion))
      setContextText(limitText(storedContext))
      setOutputText(limitText(storedOutput))
      setLimitsSource(selectedModel?.limitsSource)
      setLookup({ state: 'idle' })
      setApiFormat(storedApiFormat)
      setDetectedFormat(storedDetected)
      setEfforts(storedEfforts)
      setDefaultSel(storedDefault)
    }
    setIsOpen(open)
  }

  // Handle keyboard events for Enter key
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && hasUnsavedChanges() && validation.ok && !isLoading) {
      e.preventDefault()
      handleSaveChanges()
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={handleDialogChange}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground pointer-coarse:size-11"
          aria-label={t('providers:editModelLabel', {
            modelId: getModelDisplayName(selectedModel),
          })}
        >
          <Pencil aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle className="line-clamp-1" title={selectedModel.id}>
            {t('providers:editModel.title', { modelId: selectedModel.id })}
          </DialogTitle>
          <DialogDescription>
            {t('providers:editModel.description')}
          </DialogDescription>
        </DialogHeader>

        {/* Model Display Name Section */}
        <div className="py-1">
          <label
            htmlFor="display-name"
            className="mb-1.5 block text-xs font-medium text-fg-2"
          >
            {t('providers:editModel.displayName')}
          </label>
          <Input
            id="display-name"
            value={displayName}
            onChange={(e) => handleDisplayNameChange(e.target.value)}
            placeholder={t('providers:editModel.displayNamePlaceholder')}
            className="w-full"
            disabled={isLoading}
            aria-invalid={!validation.ok}
            aria-describedby="display-name-help"
          />
          <p id="display-name-help" className="text-xs mt-1">
            {validation.ok ? (
              <span className="text-muted-foreground">
                {t('providers:editModel.displayNameHelp', {
                  modelId: selectedModel.id,
                })}
              </span>
            ) : (
              // An error carries an icon as well as its colour and words.
              <span className="inline-flex items-start gap-1 text-destructive">
                <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
                {validation.error === 'empty'
                  ? t('providers:editModel.displayNameEmpty')
                  : t('providers:editModel.displayNameDuplicate')}
              </span>
            )}
          </p>
        </div>

        <div className="py-1">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="input-cost" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.inputCost')}
              </label>
              <Input
                id="input-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={inputCost}
                onChange={(e) => setInputCost(e.target.value)}
                disabled={isLoading}
                aria-invalid={inputParsed === 'bad'}
              />
            </div>
            <div>
              <label htmlFor="output-cost" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.outputCost')}
              </label>
              <Input
                id="output-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={outputCost}
                onChange={(e) => setOutputCost(e.target.value)}
                disabled={isLoading}
                aria-invalid={outputParsed === 'bad'}
              />
            </div>
            <div>
              <label htmlFor="cached-input-cost" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.cachedInputCost')}
              </label>
              <Input
                id="cached-input-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={cachedCost}
                onChange={(e) => setCachedCost(e.target.value)}
                disabled={isLoading}
                aria-invalid={cachedParsed === 'bad'}
              />
            </div>
            <div>
              <label htmlFor="cache-write-cost" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.cacheWriteCost')}
              </label>
              <Input
                id="cache-write-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={writeCost}
                onChange={(e) => setWriteCost(e.target.value)}
                disabled={isLoading}
                aria-invalid={writeParsed === 'bad'}
              />
            </div>
          </div>
          {costsValid ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('providers:editModel.costHelp')}
            </p>
          ) : (
            <p
              role="alert"
              className="mt-1 inline-flex items-start gap-1 text-xs text-destructive"
            >
              <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
              {t('providers:editModel.costInvalid')}
            </p>
          )}
        </div>

        <div className="py-1">
          <h3 className="mb-2 text-[length:calc(var(--ui-font-base)*0.8125)] font-semibold text-foreground">
            {t('providers:editModel.limits.title')}
          </h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="context-window" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.limits.context')}
              </label>
              <Input
                id="context-window"
                name="context-window"
                autoComplete="off"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={contextText}
                onChange={(e) => editLimit(setContextText)(e.target.value)}
                disabled={isLoading}
                aria-invalid={ctxLimit === 'bad'}
                className="tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="max-output-tokens" className="mb-1.5 block text-xs font-medium text-fg-2">
                {t('providers:editModel.limits.output')}
              </label>
              <Input
                id="max-output-tokens"
                name="max-output-tokens"
                autoComplete="off"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={outputText}
                onChange={(e) => editLimit(setOutputText)(e.target.value)}
                disabled={isLoading}
                aria-invalid={outLimit === 'bad'}
                className="tabular-nums"
              />
            </div>
          </div>
          {limitsValid ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('providers:editModel.limits.help')}
            </p>
          ) : (
            <p
              role="alert"
              className="mt-1 inline-flex items-start gap-1 text-xs text-destructive"
            >
              <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
              {t('providers:editModel.limits.invalid')}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="pointer-coarse:h-11"
              onClick={handleLookup}
              disabled={isLoading || lookup.state === 'loading'}
            >
              {lookup.state === 'loading' ? (
                <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
              ) : (
                <Globe aria-hidden />
              )}
              {lookup.state === 'loading'
                ? t('providers:editModel.limits.lookingUp')
                : t('providers:editModel.limits.lookUp')}
            </Button>
            {limitsSource === 'models.dev' && (
              <span className="rounded-sm bg-accent px-1.5 py-0.5 text-xs text-muted-foreground">
                {t('providers:editModel.limits.fromModelsDev')}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
            {lookup.state === 'found'
              ? t('providers:editModel.limits.found', { match: lookup.match })
              : lookup.state === 'none'
                ? t('providers:editModel.limits.notFound')
                : lookup.state === 'failed'
                  ? t('providers:editModel.limits.failed')
                  : t('providers:editModel.limits.lookupHelp')}
          </p>
        </div>

        {showApiFormat && (
          <div className="py-1">
            <h3 className="mb-2 text-[length:calc(var(--ui-font-base)*0.8125)] font-semibold text-foreground">
              <label htmlFor="api-format">
                {t('providers:editModel.apiFormat.title')}
              </label>
            </h3>
            <Select
              id="api-format"
              value={apiFormat}
              onChange={(e) => setApiFormat(e.target.value as ApiFormatSetting)}
              disabled={isLoading}
            >
              <option value="auto">{t('providers:editModel.apiFormat.auto')}</option>
              <option value="chat">{t('providers:editModel.apiFormat.chat')}</option>
              <option value="responses">
                {t('providers:editModel.apiFormat.responses')}
              </option>
            </Select>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('providers:editModel.apiFormat.help')}
            </p>
            {detectedFormat && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="rounded-sm bg-accent px-1.5 py-0.5 text-xs text-muted-foreground">
                  {t('providers:editModel.apiFormat.detected', {
                    format: formatName(detectedFormat),
                  })}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="pointer-coarse:h-11"
                  onClick={() => setDetectedFormat(undefined)}
                  disabled={isLoading}
                >
                  {t('providers:editModel.apiFormat.reset')}
                </Button>
              </div>
            )}
          </div>
        )}

        {showReasoning && (
          <div className="py-1">
            <h3 className="mb-2 text-[length:calc(var(--ui-font-base)*0.8125)] font-semibold text-foreground">
              {t('providers:editModel.reasoning.title')}
            </h3>
            <div
              role="group"
              aria-label={t('providers:editModel.reasoning.supported')}
              aria-describedby="supported-efforts-help"
              className="flex flex-wrap gap-2"
            >
              {EFFORT_LEVELS.map((level) => (
                <Button
                  key={level}
                  type="button"
                  variant={efforts.includes(level) ? 'default' : 'outline'}
                  size="sm"
                  className="pointer-coarse:h-11"
                  aria-pressed={efforts.includes(level)}
                  onClick={() => toggleEffort(level)}
                  disabled={isLoading}
                >
                  {efforts.includes(level) && <Check aria-hidden />}
                  {effortLabel(level)}
                </Button>
              ))}
            </div>
            <p
              id="supported-efforts-help"
              className="mt-1 text-xs text-muted-foreground"
              aria-live="polite"
            >
              {efforts.length === 0 && profileLevels.length > 0
                ? t('providers:editModel.reasoning.known', {
                    levels: profileLevels.map(effortLabel).join(', '),
                  })
                : t('providers:editModel.reasoning.supportedHelp')}
            </p>
            <label
              htmlFor="default-effort"
              className="mb-2 mt-3 block text-xs font-medium text-foreground"
            >
              {t('providers:editModel.reasoning.default')}
            </label>
            <Select
              id="default-effort"
              aria-describedby="default-effort-help"
              value={defaultSel}
              onChange={(e) =>
                setDefaultSel(e.target.value as EffortLevel | 'auto' | 'none')
              }
              disabled={isLoading}
            >
              <option value="auto">
                {automaticDefault
                  ? t('providers:editModel.reasoning.auto', {
                      level: effortLabel(automaticDefault),
                    })
                  : t('providers:editModel.reasoning.autoNone')}
              </option>
              <option value="none">{t('providers:editModel.reasoning.none')}</option>
              {(efforts.length ? efforts : profileLevels).map((level) => (
                <option key={level} value={level}>
                  {effortLabel(level)}
                </option>
              ))}
            </Select>
            <p
              id="default-effort-help"
              className="mt-1 text-xs text-muted-foreground"
            >
              {t('providers:editModel.reasoning.defaultHelp')}
            </p>
          </div>
        )}

        {/* Warning Banner */}
        <div className="rounded-md border border-border bg-warning-tint p-3">
          <div className="flex items-start gap-3">
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0 text-warning"
              aria-hidden
            />
            <div className="text-sm">
              <p className="mb-1 font-medium text-foreground">
                {t('providers:editModel.warning.title')}
              </p>
              <p className="text-muted-foreground">
                {t('providers:editModel.warning.description')}
              </p>
            </div>
          </div>
        </div>

        <div className="py-1">
          <h3 className="mb-2 text-[length:calc(var(--ui-font-base)*0.8125)] font-semibold text-foreground">
            {t('providers:editModel.capabilities')}
          </h3>
          <div className="space-y-4">
            <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-0">
              <div className="flex items-center gap-2">
                <Wrench className="size-4 text-muted-foreground" aria-hidden />
                <span className="text-sm">
                  {t('providers:editModel.tools')}
                </span>
              </div>
              <Switch
                id="tools-capability"
                checked={capabilities.tools}
                onCheckedChange={(checked) =>
                  handleCapabilityChange('tools', checked)
                }
                disabled={isLoading}
              />
            </div>

            <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-0">
              <div className="flex items-center gap-2">
                <Eye className="size-4 text-muted-foreground" aria-hidden />
                <span className="text-sm">
                  {t('providers:editModel.vision')}
                </span>
              </div>
              <Switch
                id="vision-capability"
                checked={capabilities.vision}
                onCheckedChange={(checked) =>
                  handleCapabilityChange('vision', checked)
                }
                disabled={isLoading}
              />
            </div>

            <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-0">
              <div className="flex items-center gap-2">
                <Headphones className="size-4 text-muted-foreground" aria-hidden />
                <span className="text-sm">
                  {t('providers:editModel.audio')}
                </span>
              </div>
              <Switch
                id="audio-capability"
                checked={capabilities.audio}
                onCheckedChange={(checked) =>
                  handleCapabilityChange('audio', checked)
                }
                disabled={isLoading}
              />
            </div>

            <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-0">
              <div className="flex items-center gap-2">
                <Video className="size-4 text-muted-foreground" aria-hidden />
                <span className="text-sm">
                  {t('providers:editModel.video')}
                </span>
              </div>
              <Switch
                id="video-capability"
                checked={capabilities.video}
                onCheckedChange={(checked) =>
                  handleCapabilityChange('video', checked)
                }
                disabled={isLoading}
              />
            </div>
          </div>
        </div>

        {/* Save Button */}
        <div className={`flex justify-end ${STICKY_DIALOG_FOOTER}`}>
          <Button
            onClick={handleSaveChanges}
            disabled={!hasUnsavedChanges() || !validation.ok || !costsValid || !limitsValid || isLoading}
            size="sm"
            className="pointer-coarse:h-11"
          >
            {isLoading ? (
              <>
                <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
                {t('common:savingEllipsis')}
              </>
            ) : (
              t('common:saveChanges')
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
