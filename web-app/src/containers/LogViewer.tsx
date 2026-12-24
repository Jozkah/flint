import { useCopiedFlag } from '@/hooks/useCopiedFlag'
import { useMemo, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Icon } from '@/components/ui/icon'
import { EnginePage, PageHead, SearchField } from '@/containers/engine/EngineKit'
import { Segmented } from '@/components/ui/segmented'
import { useServiceHub } from '@/hooks/useServiceHub'
import { Button } from '@/components/ui/button'
import { Frame, FrameBody } from '@/components/ui/frame'
import { useTranslation } from '@/i18n/react-i18next-compat'
import type { LogEntry } from '@/services/app/types'
import { cn } from '@/lib/utils'
import {
  filterLogs,
  LOG_LEVEL_FILTERS,
  type LogLevelFilter,
} from '@/lib/logFilter'
import { SystemPageHeader } from '@/containers/SystemPageHeader'
import { useHeaderSlot } from '@/components/shell/HeaderSlot'
import { redactSecrets } from '@/lib/redact'
import { formatLogTimestamp } from '@/lib/logTime'

const MAX_RENDERED_LINES = 3000

/**
 * The short name of the module a line came from: the last segment of its
 * Rust target (`app_lib::core::server::proxy` is "proxy").
 */
function logSource(log: Pick<LogEntry, 'target'>): string | undefined {
  const parts = (log.target ?? '').split('::').filter(Boolean)
  return parts[parts.length - 1]
}

/** One line as plain text, the way it is shown. */
function logAsText(log: LogEntry): string {
  const source = logSource(log)
  return `[${formatLogTimestamp(log.timestamp)}] ${log.level.toUpperCase()} ${
    source ? `${source}: ` : ''
  }${log.message}`
}

/** The lines as plain text, oldest first as the file has them. */
function logsAsText(logs: LogEntry[]): string {
  return logs.map(logAsText).join('\n')
}

const LEVEL_LABEL_KEY: Record<LogLevelFilter, string> = {
  all: 'logs:levelAll',
  error: 'logs:levelError',
  warn: 'logs:levelWarn',
  info: 'logs:levelInfo',
  debug: 'logs:levelDebug',
}

/** Copies every line shown in the viewer. */
export function CopyLogsButton({ logs }: { logs: LogEntry[] }) {
  const { t } = useTranslation()
  const [copied, setCopied] = useCopiedFlag(2000)

  const copy = async () => {
    try {
      // Redacted as the log export is: a copied log gets pasted into issues.
      await navigator.clipboard.writeText(redactSecrets(logsAsText(logs)))
      setCopied(true)
    } catch (error) {
      console.error('Failed to copy logs:', error)
    }
  }

  return (
    <Button
      variant="outline"
      size="sm"
      className="pointer-coarse:h-11"
      disabled={logs.length === 0}
      onClick={() => void copy()}
      data-testid="copy-logs"
    >
      {copied ? <Check /> : <Copy />}
      {copied ? t('logs:copied') : t('logs:copy')}
    </Button>
  )
}

/**
 * The webview's console forwarder prefixes every line with where it was
 * logged (`forward@http://localhost:1420/src/services/app/console-logger.ts:22:10: `).
 * Noise for reading; the expanded row still shows it.
 */
const CALL_SITE_PREFIX = /^[\w$.<>]*@(?:https?|tauri|file|asset):\/\/\S+?:\d+:\d+:?\s*/

/** The message as it is shown on the one-line row. */
export function displayLogMessage(message: string): string {
  return message.replace(CALL_SITE_PREFIX, '')
}

/**
 * One log line as a terminal shows it: `[time] LEVEL source: message`, on one
 * line with an ellipsis. Clicking the row opens it in full, with the call
 * site the row leaves out. Errors read red, a warning's level amber and debug
 * lines muted.
 */
function LogLine({ log }: { log: LogEntry }) {
  const source = logSource(log)
  const [open, setOpen] = useState(false)
  const short = displayLogMessage(log.message)
  return (
    <button
      type="button"
      aria-expanded={open}
      data-testid="log-line"
      onClick={() => {
        // A drag to select text is not a click to expand.
        if (window.getSelection()?.toString()) return
        setOpen((v) => !v)
      }}
      className={cn(
        'block w-full min-w-0 cursor-pointer rounded-sm text-left text-fg-2 outline-hidden select-text hover:bg-accent/50 focus-visible:ring-[2px] focus-visible:ring-ring/40',
        open ? 'whitespace-pre-wrap break-words' : 'truncate',
        log.level === 'error' && 'text-destructive',
        log.level === 'debug' && 'text-muted-foreground'
      )}
    >
      <span className="text-subtle-foreground">
        [{formatLogTimestamp(log.timestamp)}]
      </span>{' '}
      <b className={cn('font-semibold', log.level === 'warn' && 'text-warning')}>
        {log.level.toUpperCase()}
      </b>{' '}
      {source ? `${source}: ` : ''}
      {open ? log.message : short}
    </button>
  )
}

/**
 * The Logs page shared by the app log and the Local API Server log, as the
 * design has it: the page title with Copy logs, then one frame holding the
 * search, the level filter, a line count and the lines, newest first.
 *
 * Inside the shell it is an engine page. In the logs' own window the title and
 * actions move to the bar SystemPageHeader draws.
 */
export function LogsDashboard({
  title,
  description,
  logs,
  readError,
}: {
  title: string
  description: string
  /** The log file's name; kept for callers, the frame is titled by the page. */
  fileName?: string
  logs: LogEntry[]
  /** Why the log could not be read, shown above the lines; null when it can. */
  readError?: string | null
}) {
  const { t } = useTranslation()
  const inShell = useHeaderSlot() !== null
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState<LogLevelFilter>('all')

  const shown = useMemo(() => filterLogs(logs, query, level), [logs, query, level])
  // Only the newest lines become DOM rows: a full 10 MB log is ~100k lines,
  // which froze the window. Search and Copy still cover every line.
  const newest = useMemo(
    () => shown.slice(-MAX_RENDERED_LINES).reverse(),
    [shown]
  )

  const serviceHub = useServiceHub()
  const openFolder = async () => {
    try {
      const folder = await serviceHub.app().getJanDataFolder()
      if (!folder) return
      await serviceHub.opener().openPath(await serviceHub.path().join(folder, 'logs'))
    } catch (error) {
      console.error('Failed to open the logs folder:', error)
    }
  }

  const actions = (
    <>
      <CopyLogsButton logs={shown} />
      <Button
        variant="outline"
        size="sm"
        className="pointer-coarse:h-11"
        onClick={() => void openFolder()}
        data-testid="open-logs-folder"
      >
        <Icon name="x-folder" size={14} />
        {t('logs:openFolder')}
      </Button>
    </>
  )

  const viewer = (
    // No frame title: the page already says Logs right above.
    <Frame className="w-full">
      <FrameBody className="gap-0 p-0">
        <div
          className="flex flex-wrap items-center gap-3 border-b border-dashed border-border px-3 py-2.5"
          data-testid="log-toolbar"
        >
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder={t('logs:search')}
            className="w-full sm:w-[220px]"
          />
          {/* Scrolls sideways, which clips; the padding keeps the taps just
              above and below the filters. */}
          <div className="max-w-full min-w-0 overflow-x-auto max-sm:w-full pointer-coarse:-my-2 pointer-coarse:py-2">
            <Segmented<LogLevelFilter>
              size="sm"
              className="w-full sm:w-[440px] sm:min-w-[26rem]"
              aria-label={t('logs:filterLabel')}
              value={level}
              onValueChange={setLevel}
              options={LOG_LEVEL_FILTERS.map((value) => ({
                value,
                label: t(LEVEL_LABEL_KEY[value]),
              }))}
            />
          </div>
          <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
            {t('logs:shown', { shown: shown.length, total: logs.length })}
          </span>
        </div>
        {readError && (
          <p
            role="alert"
            data-testid="log-read-error"
            className="border-b border-dashed border-border px-3 py-2 text-xs text-destructive"
          >
            {t('logs:readFailed', { message: readError })}
          </p>
        )}
        <div
          role="log"
          // Focusable so the lines scroll from the keyboard (axe
          // scrollable-region-focusable).
          tabIndex={0}
          aria-label={title}
          data-testid="log-viewer"
          className="max-h-[max(240px,calc(100dvh-14rem))] min-h-[240px] overflow-auto px-3 py-2 font-mono text-xs leading-[1.7] select-text [scrollbar-width:thin]"
        >
          {newest.length === 0 ? (
            <p className="p-5 font-sans text-[length:calc(var(--ui-font-base)*0.8125)] text-muted-foreground">
              {logs.length === 0 ? t('logs:noLogs') : t('logs:noMatch')}
            </p>
          ) : (
            <>
              {newest.map((log, i) => (
                <LogLine key={shown.length - i} log={log} />
              ))}
              {shown.length > newest.length && (
                <p className="py-2 font-sans text-[length:calc(var(--ui-font-base)*0.75)] text-muted-foreground">
                  {t('logs:olderHidden', {
                    count: shown.length - newest.length,
                  })}
                </p>
              )}
            </>
          )}
        </div>
      </FrameBody>
    </Frame>
  )

  if (inShell)
    return (
      <EnginePage testId="logs-page">
        <PageHead
          title={
            <span className="flex items-center gap-2.5">
              <Icon name="sb-file" size={20} />
              {title}
            </span>
          }
          description={description}
          actions={actions}
        />
        {viewer}
      </EnginePage>
    )

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-card">
      <SystemPageHeader title={title} icon={<Icon name="sb-file" size={16} />} actions={actions} />
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-4 pb-8 [scrollbar-width:thin]">
        <div className="flex w-full min-w-0 flex-col gap-4">
          <p className="text-[length:calc(var(--ui-font-base)*0.8125)] text-muted-foreground">{description}</p>
          {viewer}
        </div>
      </div>
    </div>
  )
}
