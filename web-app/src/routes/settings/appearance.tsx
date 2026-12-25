import { createFileRoute } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import {
  SettingsPageBody,
  SettingsPageHeader,
} from '@/containers/SettingsPageHeader'
import {
  SettingsTabStrip,
  useSettingsTab,
  type SettingsTab,
} from '@/containers/SettingsTabs'
import { Card, CardItem } from '@/containers/Card'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { FontSizeSwitcher } from '@/containers/FontSizeSwitcher'
import { AccentSettings } from '@/containers/AccentSettings'
import { SidebarItemsPicker } from '@/containers/SidebarItemsPicker'
import { NotificationPositionSwitcher } from '@/containers/NotificationPositionSwitcher'
import {
  COMPLETION_SOUNDS,
  useInterfaceSettings,
  type CompletionSound,
} from '@/hooks/useInterfaceSettings'
import { Slider } from '@/components/ui/slider'
import { playCompletionSound } from '@/lib/completionSound'
import { useTheme, type DarkPalette } from '@/hooks/useTheme'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { RadioGroup } from '@/components/ui/radio-group'
import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import { toast } from 'sonner'
import { switchTheme } from '@/lib/themeTransition'
import {
  PERFORMANCE_MODES,
  resolvePerfReduced,
  usePerfDetection,
  type PerformanceMode,
} from '@/lib/perfMode'


export const Route = createFileRoute(route.settings.appearance)({
  component: InterfaceSettings,
})

type ThemeChoice = 'auto' | 'light' | 'dark'

type AppearanceTab = 'look' | 'motion'

/**
 * Light / Dark / System as one segmented control: every choice is visible,
 * the current one carries the gradient pill (which glides between choices),
 * and choosing applies at once (persisted by the theme store).
 */
function ThemeSegmented() {
  const { t } = useTranslation()
  const activeTheme = useTheme((s) => s.activeTheme)
  const setTheme = useTheme((s) => s.setTheme)
  const options: { value: ThemeChoice; label: string }[] = [
    { value: 'light', label: t('common:light') },
    { value: 'dark', label: t('common:dark') },
    { value: 'auto', label: t('common:system') },
  ]
  const index = Math.max(
    0,
    options.findIndex((o) => o.value === (activeTheme ?? 'auto'))
  )
  return (
    <div
      role="group"
      aria-label={t('settings:interface.theme')}
      data-testid="theme-segmented"
      className="relative grid w-max max-w-full min-w-[260px] grid-cols-3 gap-2"
    >
      <span
        aria-hidden
        style={{ left: `calc((100% - 1rem) / 3 * ${index} + ${index} * 0.5rem)` }}
        className="pointer-events-none absolute top-0 h-7 w-[calc((100%-1rem)/3)] rounded-lg border border-primary bg-grad transition-[left] duration-300 ease-expo pointer-coarse:h-11"
      />
      {options.map(({ value, label }, i) => {
        const pressed = i === index
        return (
          <button
            key={value}
            type="button"
            aria-pressed={pressed}
            data-state={pressed ? 'on' : 'off'}
            data-testid={`theme-option-${value}`}
            onClick={(e) => {
              if (!pressed) switchTheme(e.currentTarget, value, setTheme)
            }}
            className={cn(
              'relative z-10 inline-flex h-7 items-center justify-center gap-1.5 rounded-lg border-[0.8px] px-2 text-xs font-medium transition-[color,background-color,border-color,transform] duration-200 ease-expo outline-hidden focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96] pointer-coarse:h-11',
              pressed
                ? 'border-transparent bg-transparent text-on-grad'
                : 'border-border bg-card text-secondary-foreground hover:bg-hover-row'
            )}
          >
            <span className="truncate">{label}</span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * The dark theme's colours, Warm or Classic, as the same segmented control as
 * the theme. Light is unaffected, so the row stays enabled in light: the
 * choice applies the next time the app is dark.
 */
function DarkPaletteSegmented() {
  const { t } = useTranslation()
  const darkPalette = useTheme((s) => s.darkPalette)
  const setDarkPalette = useTheme((s) => s.setDarkPalette)
  const options: { value: DarkPalette; label: string }[] = [
    { value: 'warm', label: t('settings:appearance.darkWarm') },
    { value: 'classic', label: t('settings:appearance.darkClassic') },
  ]
  const index = Math.max(
    0,
    options.findIndex((o) => o.value === darkPalette)
  )
  return (
    <div
      role="group"
      aria-label={t('settings:appearance.darkColorsLabel')}
      data-testid="dark-palette-segmented"
      className="relative grid w-max max-w-full min-w-[260px] grid-cols-2 gap-2"
    >
      <span
        aria-hidden
        style={{ left: `calc((100% - 0.5rem) / 2 * ${index} + ${index} * 0.5rem)` }}
        className="pointer-events-none absolute top-0 h-7 w-[calc((100%-0.5rem)/2)] rounded-lg border border-primary bg-grad transition-[left] duration-300 ease-expo pointer-coarse:h-11"
      />
      {options.map(({ value, label }, i) => {
        const pressed = i === index
        return (
          <button
            key={value}
            type="button"
            aria-pressed={pressed}
            data-state={pressed ? 'on' : 'off'}
            data-testid={`dark-palette-option-${value}`}
            onClick={() => {
              if (!pressed) setDarkPalette(value)
            }}
            className={cn(
              'relative z-10 inline-flex h-7 items-center justify-center gap-1.5 rounded-lg border-[0.8px] px-2 text-xs font-medium transition-[color,background-color,border-color,transform] duration-200 ease-expo outline-hidden focus-visible:ring-[3px] focus-visible:ring-ring/40 active:scale-[.96] pointer-coarse:h-11',
              pressed
                ? 'border-transparent bg-transparent text-on-grad'
                : 'border-border bg-card text-secondary-foreground hover:bg-hover-row'
            )}
          >
            <span className="truncate">{label}</span>
          </button>
        )
      })}
    </div>
  )
}

function InterfaceSettings() {
  const { t } = useTranslation()
  const {
    resetInterface,
    coloredUserBubble,
    setColoredUserBubble,
    reduceMotion,
    setReduceMotion,
    increaseContrast,
    setIncreaseContrast,
  } = useInterfaceSettings()

  const tabs: SettingsTab<AppearanceTab>[] = [
    {
      id: 'look',
      label: t('settings:appearance.tabLook', { defaultValue: 'Look' }),
      anchors: [
        'settings-appearance-theme',
        'settings-appearance-dark-colors',
        'settings-appearance-accent*',
        'settings-appearance-font-size',
        'settings-appearance-increase-contrast',
        'settings-appearance-notification-position',
        'settings-appearance-sidebar-items',
      ],
    },
    {
      id: 'motion',
      label: t('settings:appearance.tabMotion', {
        defaultValue: 'Motion and sound',
      }),
      anchors: [
        'settings-appearance-reduce-motion',
        'settings-appearance-performance-mode',
        'settings-appearance-completion-sound*',
      ],
    },
  ]
  const [tab, setTab] = useSettingsTab(tabs)

  const theme = (
    <Card title={t('settings:appearance.themeGroup')}>
      <CardItem
        anchor="settings-appearance-theme"
        title={t('settings:appearance.themeLabel')}
        description={t('settings:appearance.themeHint')}
        actions={<ThemeSegmented />}
        classNameWrapperAction="sm:max-w-full"
      />
      <CardItem
        anchor="settings-appearance-dark-colors"
        title={t('settings:appearance.darkColorsLabel')}
        description={t('settings:appearance.darkColorsHint')}
        actions={<DarkPaletteSegmented />}
        classNameWrapperAction="sm:max-w-full"
      />
    </Card>
  )

  const motion = (
    <Card title={t('settings:appearance.motionGroup')}>
      <CardItem
        anchor="settings-appearance-reduce-motion"
        title={t('settings:appearance.reduceMotion')}
        description={t('settings:appearance.reduceMotionDesc')}
        actions={
          <Switch
            aria-label={t('settings:appearance.reduceMotion')}
            data-testid="reduce-motion-switch"
            checked={Boolean(reduceMotion)}
            onCheckedChange={(v) => setReduceMotion?.(v)}
          />
        }
      />
      <PerformanceModeSetting />
    </Card>
  )

  const reading = (
    <Card title={t('settings:appearance.readingGroup')}>
      <CardItem
        anchor="settings-appearance-font-size"
        title={t('settings:interface.fontSize')}
        description={t('settings:interface.fontSizeDesc')}
        actions={<FontSizeSwitcher />}
      />
      <CardItem
        anchor="settings-appearance-increase-contrast"
        title={t('settings:appearance.increaseContrast')}
        description={t('settings:appearance.increaseContrastDesc')}
        actions={
          <Switch
            aria-label={t('settings:appearance.increaseContrast')}
            data-testid="increase-contrast-switch"
            checked={Boolean(increaseContrast)}
            onCheckedChange={(v) => setIncreaseContrast?.(v)}
          />
        }
      />
      <CardItem
        title={t('settings:interface.coloredUserBubble')}
        description={t('settings:interface.coloredUserBubbleDesc')}
        actions={
          <Switch
            aria-label={t('settings:interface.coloredUserBubble')}
            checked={coloredUserBubble}
            onCheckedChange={setColoredUserBubble}
          />
        }
      />
    </Card>
  )

  const sidebarItems = (
    <Card
      title={t('settings:sidebarItems.title')}
      description={t('settings:sidebarItems.description')}
      anchor="settings-appearance-sidebar-items"
    >
      <SidebarItemsPicker />
    </Card>
  )

  const layout = (
    <Card
      title={t('settings:appearance.layoutGroup', { defaultValue: 'Layout' })}
    >
      <CardItem
        anchor="settings-appearance-notification-position"
        title={t('settings:interface.notificationPosition')}
        description={t('settings:interface.notificationPositionDesc')}
        actions={<NotificationPositionSwitcher />}
      />
    </Card>
  )

  const reset = (
    <Card title={t('settings:appearance.resetGroup')}>
      <CardItem
        title={t('settings:interface.resetToDefault')}
        description={t('settings:interface.resetToDefaultDesc')}
        actions={
          <Button
            variant="destructive"
            className="pointer-coarse:h-11"
            onClick={() => {
              resetInterface()
              toast.success(t('settings:interface.resetInterfaceSuccess'), {
                id: 'reset-interface',
                description: t('settings:interface.resetInterfaceSuccessDesc'),
              })
            }}
          >
            {t('common:reset')}
          </Button>
        }
      />
    </Card>
  )

  return (
    <div className="flex h-full w-full flex-col">
      <SettingsPageHeader title={t('common:appearance')} />
      <SettingsPageBody
        title={t('common:appearance')}
        description={t('settings:pageDesc.appearance')}
        actions={
          <SettingsTabStrip
            tabs={tabs}
            value={tab}
            onChange={setTab}
            label={t('common:appearance')}
          />
        }
        // Slots count hidden groups, so each tab keeps its own columns. The
        // Sidebar items card is wide and holds a long list, so it spans both
        // columns under the balanced rows.
        layout={[0, 1, 0, 1, 1, 2, 0, 1]}
      >
        {tab === 'look' && theme}
        {tab === 'look' && <AccentSettings />}
        {tab === 'look' && reading}
        {tab === 'look' && layout}
        {tab === 'look' && reset}
        {tab === 'look' && sidebarItems}
        {tab === 'motion' && motion}
        {tab === 'motion' && <CompletionSoundSettings />}
      </SettingsPageBody>
    </div>
  )
}

const LABEL: Record<CompletionSound, string> = {
  off: 'settings:appearance.completionSoundOff',
  background: 'settings:appearance.completionSoundBackground',
  always: 'settings:appearance.completionSoundAlways',
  approval: 'settings:appearance.completionSoundApproval',
}

/** The value a radio-group key moves to (arrows wrap, Home / End jump). */
function stepRadio<T>(values: readonly T[], current: T, key: string): T | undefined {
  const i = Math.max(0, values.indexOf(current))
  const n = values.length
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return values[(i + 1) % n]
    case 'ArrowLeft':
    case 'ArrowUp':
      return values[(i - 1 + n) % n]
    case 'Home':
      return values[0]
    case 'End':
      return values[n - 1]
    default:
      return undefined
  }
}

const PERF_LABEL: Record<PerformanceMode, string> = {
  auto: 'settings:appearance.performanceModeAuto',
  reduced: 'settings:appearance.performanceModeReduced',
  full: 'settings:appearance.performanceModeFull',
}

/** Settings › Appearance › Motion: Performance mode, with what Auto found. */
export function PerformanceModeSetting() {
  const { t } = useTranslation()
  const mode = useInterfaceSettings((s) => s.performanceMode)
  const setMode = useInterfaceSettings((s) => s.setPerformanceMode)
  const detection = usePerfDetection((s) => s.detection)
  const reduced = resolvePerfReduced(mode, detection)
  const why =
    mode === 'reduced'
      ? t('settings:appearance.perfReasonChosen')
      : detection.reason === 'cores'
        ? t('settings:appearance.perfReasonCores', { n: detection.cores })
        : detection.reason === 'memory'
          ? t('settings:appearance.perfReasonMemory', { n: detection.memoryGb })
          : detection.reason === 'frames'
            ? t('settings:appearance.perfReasonFrames')
            : detection.reason === 'motion'
              ? t('settings:appearance.perfReasonMotion')
              : t('settings:appearance.perfReasonData')
  const current = reduced
    ? t('settings:appearance.performanceModeNowReduced', { why })
    : t('settings:appearance.performanceModeNowFull')
  return (
    <CardItem
      column
      anchor="settings-appearance-performance-mode"
      title={t('settings:appearance.performanceMode')}
      description={
        <>
          {t('settings:appearance.performanceModeDesc')}{' '}
          <span data-testid="performance-mode-current">{current}</span>
        </>
      }
      actions={
        // Radix radio group: one tab stop (roving tabindex) and arrow focus.
        // Radix only selects on arrow focus while the key is still down, so the
        // keys also pick the mode here; Home / End jump to the first / last.
        <RadioGroup
          value={mode}
          onValueChange={(v) => setMode(v as PerformanceMode)}
          onKeyDown={(e) => {
            const next = stepRadio(PERFORMANCE_MODES, mode, e.key)
            if (next !== undefined && next !== mode) setMode(next)
          }}
          orientation="horizontal"
          loop
          aria-label={t('settings:appearance.performanceMode')}
          data-testid="performance-mode"
          className="inline-flex flex-wrap gap-0 rounded-md border border-border p-0.5"
        >
          {PERFORMANCE_MODES.map((m) => (
            <RadioGroupPrimitive.Item
              key={m}
              value={m}
              data-mode={m}
              className={cn(
                'rounded px-2.5 py-1 text-xs outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:py-2.5',
                mode === m ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground'
              )}
            >
              {t(PERF_LABEL[m])}
            </RadioGroupPrimitive.Item>
          ))}
        </RadioGroup>
      }
    />
  )
}

/** Settings › Appearance › Sounds: when a finished answer plays a sound. */
export function CompletionSoundSettings() {
  const { t } = useTranslation()
  const mode = useInterfaceSettings((s) => s.completionSound)
  const volume = useInterfaceSettings((s) => s.completionSoundVolume)
  const setMode = useInterfaceSettings((s) => s.setCompletionSound)
  const setVolume = useInterfaceSettings((s) => s.setCompletionSoundVolume)

  return (
    <Card title={t('settings:appearance.soundGroup')}>
      <CardItem
        column
        anchor="settings-appearance-completion-sound"
        title={t('settings:appearance.completionSound')}
        description={t('settings:appearance.completionSoundDesc')}
        actions={
          <div
            role="radiogroup"
            aria-label={t('settings:appearance.completionSound')}
            data-testid="completion-sound-mode"
            onKeyDown={(e) => {
              // Roving tabindex: arrows / Home / End pick and focus the next radio.
              const next = stepRadio(COMPLETION_SOUNDS, mode, e.key)
              if (next === undefined) return
              e.preventDefault()
              if (next !== mode) setMode(next)
              e.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus()
            }}
            // Two even columns: four options never leave one alone on a
            // ragged second line.
            className="grid w-full max-w-md grid-cols-2 gap-0.5 rounded-md border border-border p-0.5"
          >
            {COMPLETION_SOUNDS.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                tabIndex={mode === m ? 0 : -1}
                data-mode={m}
                onClick={() => setMode(m)}
                className={cn(
                  'min-w-0 rounded px-2.5 py-1 text-xs leading-tight pointer-coarse:py-2.5',
                  mode === m ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground'
                )}
              >
                {t(LABEL[m])}
              </button>
            ))}
          </div>
        }
      />
      <CardItem
        anchor="settings-appearance-completion-sound-volume"
        title={t('settings:appearance.completionSoundVolume')}
        actions={
          <div className="flex items-center gap-3">
            <Slider
              aria-label={t('settings:appearance.completionSoundVolume')}
              data-testid="completion-sound-volume"
              className="w-32"
              min={0}
              max={100}
              step={5}
              value={[Math.round(volume * 100)]}
              onValueChange={([v]) => setVolume(v / 100)}
            />
            <Button
              size="sm"
              variant="outline"
              data-testid="completion-sound-preview"
              onClick={() => playCompletionSound(volume, { force: true })}
            >
              {t('settings:appearance.completionSoundPreview')}
            </Button>
          </div>
        }
      />
    </Card>
  )
}
