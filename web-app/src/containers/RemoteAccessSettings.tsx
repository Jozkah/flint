import { useCallback, useEffect, useRef, useState } from 'react'
import { useCopiedFlag } from '@/hooks/useCopiedFlag'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Segmented } from '@/components/ui/segmented'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Card, CardItem } from '@/containers/Card'
import { QrCode } from '@/containers/QrCode'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useRemoteAccess } from '@/hooks/useRemoteAccess'
import {
  remoteApi,
  type RemoteApi,
  type RemoteConfig,
  type RemoteInterface,
  type RemotePairing,
  type RemoteStatus,
} from '@/lib/remote/api'
import { countdown } from '@/lib/remote/format'

export type RemoteAccessAnchors = {
  enable: string
  interface: string
  approvals: string
  devices: string
}

const IFACES: RemoteInterface[] = ['tailscale', 'lan', 'localhost']

function detectedFor(status: RemoteStatus, iface: RemoteInterface): string | null {
  if (iface === 'localhost') return '127.0.0.1'
  return iface === 'tailscale' ? status.detected.tailscale : status.detected.lan
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

/**
 * Settings › Remote access: the switch, where Flint listens, what phones may
 * approve, and the paired phones. The backend owns every setting and
 * enforces the approval switches itself; this page only edits them.
 */
export function RemoteAccessSettings({
  api = remoteApi,
  anchors,
}: {
  api?: RemoteApi
  anchors?: RemoteAccessAnchors
}) {
  const { t } = useTranslation()
  const status = useRemoteAccess((s) => s.status)
  const devices = useRemoteAccess((s) => s.devices)
  const [portInput, setPortInput] = useState('')
  const [hostInput, setHostInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pairOpen, setPairOpen] = useState(false)

  const refresh = useCallback(async () => {
    const [s, d] = await Promise.all([api.getStatus(), api.listDevices()])
    useRemoteAccess.setState({ status: s, devices: d })
    setPortInput(String(s.config.port))
    setHostInput(s.config.customHost ?? '')
  }, [api])

  useEffect(() => {
    void refresh().catch((e) => setError(String(e)))
  }, [refresh])

  const save = async (patch: Partial<RemoteConfig>) => {
    if (!status) return
    setError(null)
    try {
      const next = await api.setConfig({ ...status.config, ...patch })
      useRemoteAccess.setState({ status: next })
      setPortInput(String(next.config.port))
      setHostInput(next.config.customHost ?? '')
    } catch (e) {
      setError(String(e))
    }
  }

  const revoke = async (id: string) => {
    await api.revokeDevice(id).catch((e) => setError(String(e)))
    await refresh().catch(() => {})
  }

  if (!status) {
    return error ? <p className="px-4 text-xs text-destructive">{error}</p> : null
  }
  const cfg = status.config
  const serving = status.serving
  const detected = detectedFor(status, cfg.interface)

  // Why "Pair a device" is off, said next to the button instead of leaving it dead.
  const pairBlockedReason = status.running
    ? null
    : !cfg.enabled
      ? t('remote:pairOff')
      : cfg.interface === 'localhost'
        ? t('remote:pairLocalhost')
        : status.error
          ? t('remote:startError', { error: status.error })
          : t('remote:notRunning')

  const connectionText = !serving
    ? t('remote:notRunning')
    : serving.https
      ? t('remote:httpsOn', { source: t(`remote:tlsSource.${serving.tlsSource}`) })
      : cfg.interface === 'tailscale'
        ? t('remote:httpOverTailscale')
        : t('remote:httpLocal')

  return (
    <>
      <Card title={t('remote:cardAccess')}>
        <CardItem
          anchor={anchors?.enable}
          title={t('remote:enable')}
          description={t('remote:enableDesc')}
          actions={
            <Switch
              data-testid="remote-enable"
              aria-label={t('remote:enable')}
              checked={cfg.enabled}
              onCheckedChange={(enabled) => void save({ enabled })}
            />
          }
        />
        <CardItem
          anchor={anchors?.interface}
          column
          title={t('remote:reachable')}
          description={
            <span data-testid="remote-detected">
              {t('remote:reachableDesc')}{' '}
              {detected ?? t('remote:notDetected')}
            </span>
          }
          actions={
            <Segmented
              aria-label={t('remote:reachable')}
              size="sm"
              value={cfg.interface}
              onValueChange={(iface) => void save({ interface: iface })}
              options={IFACES.map((value) => ({
                value,
                label: t(`remote:iface.${value}`),
                testId: `remote-iface-${value}`,
              }))}
            />
          }
        />
        <CardItem
          title={t('remote:port')}
          description={t('remote:portDesc')}
          actions={
            <input
              type="number"
              min={1024}
              max={65535}
              data-testid="remote-port"
              aria-label={t('remote:port')}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              onBlur={() => {
                const port = Number(portInput)
                if (
                  Number.isInteger(port) &&
                  port >= 1024 &&
                  port <= 65535 &&
                  port !== cfg.port
                )
                  void save({ port })
                else setPortInput(String(cfg.port))
              }}
              className="h-8 w-24 rounded border border-border bg-card px-2 text-xs"
            />
          }
        />
        <CardItem
          title={t('remote:customHost')}
          description={t('remote:customHostDesc')}
          actions={
            <input
              type="text"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              data-testid="remote-custom-host"
              aria-label={t('remote:customHost')}
              placeholder={serving?.host ?? detected ?? ''}
              value={hostInput}
              onChange={(e) => setHostInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
              onBlur={() => {
                const customHost = hostInput.trim() || null
                if (customHost !== (cfg.customHost ?? null)) void save({ customHost })
                else setHostInput(cfg.customHost ?? '')
              }}
              className="h-8 w-56 rounded border border-border bg-card px-2 text-xs"
            />
          }
        />
        <CardItem
          title={t('remote:https')}
          description={
            <span data-testid="remote-connection">
              {serving ? `${serving.baseUrl} · ` : ''}
              {connectionText}
            </span>
          }
        />
        {serving?.fingerprint && serving.tlsSource === 'self_signed' && (
          <CardItem
            column
            title={t('remote:fingerprint')}
            description={t('remote:fingerprintDesc')}
            actions={
              <code
                data-testid="remote-fingerprint"
                className="w-full break-all font-mono text-[length:calc(var(--ui-font-base)*0.6875)]"
              >
                {serving.fingerprint}
              </code>
            }
          />
        )}
        {status.phoneApp === false && (
          <p className="px-4 pb-2 text-xs text-destructive" data-testid="remote-no-phone-app">
            {t('remote:noPhoneApp')}
            {status.phoneAppPaths?.[0] && (
              <code className="mt-1 block break-all font-mono text-[length:calc(var(--ui-font-base)*0.6875)]">{status.phoneAppPaths[0]}</code>
            )}
          </p>
        )}
        {status.error && (
          <p className="px-4 pb-2 text-xs text-destructive" data-testid="remote-error">
            {t('remote:startError', { error: status.error })}
          </p>
        )}
        {error && <p className="px-4 pb-2 text-xs text-destructive">{error}</p>}
      </Card>

      <Card title={t('remote:cardApprovals')}>
        <CardItem
          anchor={anchors?.approvals}
          title={t('remote:allowApprovals')}
          description={t('remote:allowApprovalsDesc')}
          actions={
            <Switch
              data-testid="remote-allow-approvals"
              aria-label={t('remote:allowApprovals')}
              checked={cfg.allowApprovals}
              onCheckedChange={(allowApprovals) =>
                void save(
                  // Turning approvals off takes "Always allow" with it.
                  allowApprovals ? { allowApprovals } : { allowApprovals, allowAlwaysAllow: false }
                )
              }
            />
          }
        />
        <CardItem
          title={t('remote:allowAlways')}
          description={t('remote:allowAlwaysDesc')}
          actions={
            <Switch
              data-testid="remote-allow-always"
              aria-label={t('remote:allowAlways')}
              disabled={!cfg.allowApprovals}
              checked={cfg.allowApprovals && cfg.allowAlwaysAllow}
              onCheckedChange={(allowAlwaysAllow) => void save({ allowAlwaysAllow })}
            />
          }
        />
      </Card>

      <Card
        title={t('remote:cardDevices')}
        aside={
          <>
            {pairBlockedReason && (
              <span
                id="remote-pair-reason"
                data-testid="remote-pair-reason"
                className="max-w-[28ch] text-right text-xs leading-snug text-muted-foreground"
              >
                {pairBlockedReason}
              </span>
            )}
            <Button
              size="sm"
              variant="outline"
              data-testid="remote-pair"
              disabled={!status.running}
              aria-describedby={pairBlockedReason ? 'remote-pair-reason' : undefined}
              onClick={() => setPairOpen(true)}
            >
              {t('remote:pair')}
            </Button>
          </>
        }
      >
        <CardItem
          anchor={anchors?.devices}
          align="start"
          description={
            devices.length === 0 ? (
              <span className="text-muted-foreground">{t('remote:noDevices')}</span>
            ) : (
              <ul data-testid="remote-devices" className="flex flex-col gap-2">
                {devices.map((d) => (
                  <li key={d.id} className="flex items-center gap-2">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-foreground">{d.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {d.connected
                          ? t('remote:connected')
                          : [
                              t('remote:pairedOn', { date: formatDate(d.pairedAt) }),
                              d.lastSeen
                                ? t('remote:lastSeen', { date: formatDate(d.lastSeen) })
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                      </span>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`remote-remove-${d.id}`}
                      onClick={() => void revoke(d.id)}
                    >
                      {t('remote:remove')}
                    </Button>
                  </li>
                ))}
              </ul>
            )
          }
        />
      </Card>

      {pairOpen && (
        <PairPhoneDialog
          api={api}
          onClose={() => {
            setPairOpen(false)
            void refresh().catch(() => {})
          }}
        />
      )}
    </>
  )
}

/**
 * The QR code for a phone, the address and code to type in any other browser,
 * and a live expiry. The confirmation
 * itself is `RemotePairingConfirm`, mounted app-wide, so a phone that scans
 * while this dialog is closed is still asked about.
 */
export function PairPhoneDialog({
  api = remoteApi,
  onClose,
}: {
  api?: RemoteApi
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [pairing, setPairing] = useState<RemotePairing | null>(null)
  const [deadline, setDeadline] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)
  const [copied, setCopied] = useCopiedFlag(1800)
  const lastPaired = useRemoteAccess((s) => s.lastPaired)
  const asking = useRemoteAccess((s) => s.pairingRequest !== null)

  const start = useCallback(async () => {
    setError(null)
    setCopyError(null)
    setCopied(false)
    useRemoteAccess.getState().setLastPaired(null)
    try {
      const p = await api.startPairing()
      setPairing(p)
      setDeadline(Date.now() + p.expiresInMs)
      setNow(Date.now())
    } catch (e) {
      setError(String(e))
    }
  }, [api])

  useEffect(() => {
    void start()
  }, [start])

  // A device that asked used the code up: once it is refused, show a new one.
  const wasAsking = useRef(false)
  useEffect(() => {
    if (wasAsking.current && !asking && !useRemoteAccess.getState().lastPaired) void start()
    wasAsking.current = asking
  }, [asking, start])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const expired = pairing !== null && now >= deadline

  const copyPairingLink = async () => {
    if (!pairing || expired) return
    try {
      await navigator.clipboard.writeText(pairing.url)
      setCopyError(null)
      setCopied(true)
    } catch {
      setCopied(false)
      setCopyError(t('remote:pairCopyFailed'))
    }
  }

  const close = () => {
    if (!lastPaired) void api.cancelPairing().catch(() => {})
    onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent data-testid="remote-pair-dialog">
        <DialogHeader>
          <DialogTitle>{t('remote:pairTitle')}</DialogTitle>
          <DialogDescription>
            {t('remote:pairIntro')}
          </DialogDescription>
        </DialogHeader>
        {lastPaired ? (
          <p className="text-sm" data-testid="remote-pair-done">
            {t('remote:pairDone', { name: lastPaired.name })}
          </p>
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : pairing ? (
          <div className="flex flex-col items-center gap-4">
            {expired ? (
              <p className="text-sm text-muted-foreground">{t('remote:pairExpired')}</p>
            ) : (
              <div className="grid w-full gap-4 sm:grid-cols-2">
                <div className="flex flex-col items-center gap-2 text-center text-sm">
                  <span>{t('remote:pairScan')}</span>
                  <QrCode value={pairing.url} label={t('remote:pairTitle')} />
                </div>
                <div className="flex flex-col items-center gap-3 text-center text-sm">
                  <span>{t('remote:pairBrowser')}</span>
                  <span
                    data-testid="remote-pair-address"
                    className="max-w-full select-all break-all rounded border border-border bg-card px-2 py-1 font-mono"
                  >
                    {new URL(pairing.url).origin}
                  </span>
                  <span>{t('remote:pairCode')}</span>
                  <span
                    data-testid="remote-pair-typed"
                    className="select-all font-mono text-2xl font-semibold tabular-nums tracking-[0.12em]"
                  >
                    {pairing.typedCode.slice(0, 4)} {pairing.typedCode.slice(4)}
                  </span>
                </div>
              </div>
            )}
            {!expired && (
              <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium">{t('remote:pairLink')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="remote-copy-pair-link"
                    onClick={() => void copyPairingLink()}
                  >
                    {copied ? t('remote:pairCopied') : t('remote:pairCopy')}
                  </Button>
                </div>
                <input
                  readOnly
                  aria-label={t('remote:pairLink')}
                  value={pairing.url}
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full rounded border border-border bg-card px-2 py-2 font-mono text-[length:calc(var(--ui-font-base)*0.6875)]"
                />
                {copyError && (
                  <span className="text-[length:calc(var(--ui-font-base)*0.6875)] text-destructive" role="status">
                    {copyError}
                  </span>
                )}
                <span className="text-[length:calc(var(--ui-font-base)*0.6875)] text-muted-foreground">
                  {t('remote:pairHint')}
                </span>
              </div>
            )}
            <div className="flex flex-col items-center">
              {!expired && (
                <span className="text-xs text-muted-foreground" data-testid="remote-pair-expiry">
                  {t('remote:pairExpires', { time: countdown(deadline, now) })}
                </span>
              )}
            </div>
          </div>
        ) : null}
        <DialogFooter>
          {pairing && !lastPaired && (
            <Button variant="outline" data-testid="remote-pair-new" onClick={() => void start()}>
              {t('remote:pairNew')}
            </Button>
          )}
          <Button onClick={close}>{t('remote:close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
