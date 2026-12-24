// A waiting permission prompt, as the desktop's approval card: "Approval
// needed · bash", what Flint wants to do, the command, Why, What allowing it
// means, Permission details, Deny / Allow once. Once answered -- here, on the
// computer or on another phone -- it becomes one line saying so.
import { useState } from 'react'
import type { RemoteApproval } from '@/lib/remote/protocol'
import { openSheet } from '../state/app'
import { useLive } from '../state/live'
import { usePhonePermissions } from './hooks'
import { ResolvedLine } from './live'
import { respond } from './respond'
import { SlideCommit } from './slide-commit'
import { t } from '../i18n'

export function ApprovalCard({ a }: { a: RemoteApproval }) {
  const resolved = useLive((s) => s.resolved[a.requestId])
  const perms = usePhonePermissions()
  const [choice, setChoice] = useState(a.choice?.defaultId)
  if (resolved) return <ResolvedLine r={resolved} />
  return (
    <div className="ap2" data-testid="approval-card">
      <div className="aph">
        <span>{t('approval.needed')}</span>
        <span className="aptool">{a.toolName}</span>
        {a.origin && <span className="apfrom">{t('common.from', { origin: a.origin })}</span>}
      </div>
      <div className="apt">{a.title}</div>
      {a.found?.map((f, i) => (
        <div key={i} className="apcmd" data-testid="approval-secret">
          <small className="muted">
            {f.where} · {f.rule}
          </small>
          {'\n'}
          {f.snippet}
        </div>
      ))}
      {a.subject && <div className="apcmd">{a.subject}</div>}
      {a.preview && (
        <details className="apdiff" data-testid="approval-diff">
          <summary>{t('approval.whatWouldChange')}</summary>
          <pre>
            {a.preview.split('\n').map((line, i) => (
              <span key={i} className={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}>
                {line}
                {'\n'}
              </span>
            ))}
          </pre>
        </details>
      )}
      {(a.why || a.consequences.length > 0) && (
        <dl className="apdl">
          {a.why && (
            <>
              <dt>{t('approval.why')}</dt>
              <dd>{a.why}</dd>
            </>
          )}
          {a.consequences.length > 0 && (
            <>
              <dt>{t('approval.whatAllowingMeans')}</dt>
              <dd>{a.consequences.join(' ')}</dd>
            </>
          )}
        </dl>
      )}
      {a.choice && perms.approvals && (
        <div className="askopts" role="radiogroup" aria-label={a.choice.question} style={{ padding: '4px 12px 0' }}>
          <b style={{ fontSize: 13, padding: '4px 8px' }}>{a.choice.question}</b>
          {a.choice.options.map((o) => (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={choice === o.id}
              className={`askopt${choice === o.id ? ' on' : ''}`}
              onClick={() => setChoice(o.id)}
            >
              <span className="askmark" aria-hidden />
              <span className="tx">
                <b>{o.label}</b>
                {o.description && <small>{o.description}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="apf">
        <button type="button" className="apdet" onClick={() => openSheet('permdetails', { approval: a, choice })}>
          {t('approval.details')}
        </button>
        <span style={{ flex: 1 }} />
        {perms.approvals ? (
          <>
            {a.onComputer && <span className="apnote">{t('approval.answerOnComputer')}</span>}
            <button type="button" className="btn dan" onClick={() => void respond(a, 'deny', undefined, a.denyLabel)}>
              {a.denyLabel ?? t('common.deny')}
            </button>
            {a.scopes.some((s) => s.scope === 'once') && (
              <SlideCommit
                label={a.allowLabel ?? t('common.allowOnce')}
                errorLabel={t('common.didNotWorkRetry')}
                doneLabel={t('common.allowed')}
                testId="approval-allow"
                onCommit={async () => (await respond(a, 'allow', 'once', a.allowLabel, choice)) !== undefined}
              />
            )}
          </>
        ) : (
          <span className="apnote">{t('approval.answerOnComputer')}</span>
        )}
      </div>
    </div>
  )
}
