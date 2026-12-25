// Pairing, from the QR code's link (`/m/#pair=<code>&name=<computer>`) or with
// the short code typed in: name this device, send the claim, show the 6-digit
// number to compare with the computer's, and wait there until the desktop user
// confirms.
import { useEffect, useRef, useState } from 'react'
import type { PairStatus } from '@/lib/remote/protocol'
import { I } from '../ui/icons'
import { FlintMark } from '../ui/bits'
import { guessDeviceName } from '../ui/format'
import type { RemoteClient } from '../api/client'
import { RemoteCallError } from '../api/client'
import type { PairingStore } from '../api/storage'
import { t } from '../i18n'

const POLL_MS = 1500

const TYPED_DIGITS = 8

type Phase =
  | { step: 'form'; problem?: string }
  | { step: 'sending' }
  | { step: 'waiting'; confirmNumber: string }

/** The digits of what was typed: any spacing, and the wide digits a Japanese
 * or Chinese keyboard writes. */
const digitsOf = (typed: string) => typed.normalize('NFKC').replace(/\D/g, '')

/** The computer's refusals the user can act on. */
const REFUSALS: Record<string, string> = {
  invalid_code: 'pairing.invalidCode',
  code_locked: 'pairing.codeLocked',
  rate_limited: 'pairing.tooMany',
}

const whoIs = (computer?: string) => (computer ? t('pairing.who', { computer }) : t('common.yourComputer'))

export function Pairing({
  code,
  computer: linkComputer,
  client,
  store,
  onPaired,
  pollMs = POLL_MS,
}: {
  /** From the link; without one the page asks for the code. */
  code?: string
  computer?: string
  client: RemoteClient
  store: PairingStore
  onPaired: () => void
  pollMs?: number
}) {
  const [name, setName] = useState(guessDeviceName)
  const [typed, setTyped] = useState('')
  const [computer, setComputer] = useState(linkComputer)
  // The link's code works once: when it is refused, only a new one helps.
  const [linkDead, setLinkDead] = useState(false)
  const [phase, setPhase] = useState<Phase>({ step: 'form' })
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (pollRef.current) clearTimeout(pollRef.current)
    },
    []
  )

  const byHand = !code || linkDead
  const digits = digitsOf(typed)
  const ready = !byHand || digits.length === TYPED_DIGITS
  const sendingRef = useRef(false)

  const start = async () => {
    // Enter and the button can both fire before the 'sending' state renders.
    if (sendingRef.current || !ready) return
    sendingRef.current = true
    if (pollRef.current) clearTimeout(pollRef.current)
    const deviceName = name.trim().slice(0, 64) || guessDeviceName()
    setPhase({ step: 'sending' })
    try {
      const r = await client.pair(byHand ? digits : code, deviceName)
      const computerName = computer ?? r.computerName ?? undefined
      setComputer(computerName)
      setPhase({ step: 'waiting', confirmNumber: r.confirmNumber })
      const poll = async () => {
        let s: PairStatus
        try {
          s = await client.pairStatus(r.pollId)
        } catch {
          // A dropped request: keep asking until the code expires.
          pollRef.current = setTimeout(poll, pollMs)
          return
        }
        if (s.status === 'approved') {
          store.set({
            token: s.token,
            deviceId: s.deviceId,
            deviceName,
            ...(computerName ? { computerName } : {}),
            pairedAt: Date.now(),
          })
          // Drop the code from the address bar and history.
          try {
            history.replaceState(null, '', location.pathname + location.search)
          } catch {
            // Not in a browser.
          }
          onPaired()
        } else if (s.status === 'pending') {
          pollRef.current = setTimeout(poll, pollMs)
        } else if (s.status === 'rejected') {
          usedUp(t('pairing.declined', { who: whoIs(computerName) }))
        } else {
          usedUp(t('pairing.expired'))
        }
      }
      pollRef.current = setTimeout(poll, pollMs)
    } catch (e) {
      const refusal = e instanceof RemoteCallError ? REFUSALS[e.code] : undefined
      if (refusal === REFUSALS.invalid_code) setLinkDead(true)
      sendingRef.current = false
      setPhase({
        step: 'form',
        problem: refusal ? t(refusal) : e instanceof RemoteCallError ? e.message : t('pairing.unreachable'),
      })
    }
  }

  /** Declined or left unanswered: the code is spent, whichever way it came. */
  const usedUp = (problem: string) => {
    sendingRef.current = false
    setLinkDead(true)
    setTyped('')
    setPhase({ step: 'form', problem })
  }

  const number = phase.step === 'waiting' ? phase.confirmNumber : null
  return (
    <div className="app">
      <div id="views">
        <div className="top">
          <div className="crumb" style={{ paddingLeft: 10 }}>
            <b>{t('pairing.connect')}</b>
          </div>
        </div>
        <div className="pair" data-testid="pairing">
          <FlintMark size={56} />
          <div>
            <b style={{ fontSize: 18 }}>
              {byHand && !number ? t('pairing.unpairedTitle') : t('pairing.title', { who: whoIs(computer) })}
            </b>
            <p className="muted" style={{ margin: '6px 0 0', fontSize: 13.5 }}>
              {number ? t('pairing.checkNumber') : byHand ? t('pairing.unpairedBody') : t('pairing.nameFirst')}
            </p>
          </div>
          {number && (
            <div className="code6" data-testid="confirm-number" aria-label={t('pairing.confirmationNumber', { number: number.split('').join(' ') })}>
              {number.slice(0, 3)} {number.slice(3)}
            </div>
          )}
          {phase.step !== 'waiting' ? (
            <>
              {byHand && (
                <label className="field">
                  {t('pairing.codeLabel')}
                  <input
                    className="typed-code"
                    value={typed}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="0000 0000"
                    // With a keyboard at hand the code can be typed at once; on
                    // a phone this would cover half the page with keys.
                    autoFocus={!!window.matchMedia?.('(pointer: fine)')?.matches}
                    onChange={(e) => setTyped(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void start()}
                  />
                </label>
              )}
              <label className="field">
                {t('pairing.nameLabel')}
                <input
                  value={name}
                  maxLength={64}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="off"
                  onKeyDown={(e) => e.key === 'Enter' && void start()}
                />
              </label>
              {phase.step === 'form' && phase.problem && (
                <p role="alert" style={{ margin: 0, color: 'var(--destructive)', fontSize: 13.5 }}>
                  {phase.problem}
                </p>
              )}
              <button type="button" className="btn pri big" disabled={phase.step === 'sending' || !ready} onClick={() => void start()}>
                {phase.step === 'sending' ? t('pairing.sending') : t('pairing.pair')}
              </button>
            </>
          ) : (
            <span className="muted" style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }} role="status">
              <I n="loader" spin size={14} />
              {t('pairing.waiting')}
            </span>
          )}
          <span className="muted" style={{ fontSize: 12 }}>
            {t('pairing.removeHint')}
          </span>
        </div>
      </div>
    </div>
  )
}
