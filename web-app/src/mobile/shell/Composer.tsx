import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Avatar } from '../ui/bits'
import { I } from '../ui/icons'
import { DictateButton, insertInto } from '../ui/dictate'
import { openSheet } from '../state/app'
import type { ComposerModel } from '../state/app'
import { addFiles, attachKey, attachments, pastedFiles, removeAttachment, type PhoneAttachment } from '../state/attachments'
import { readDraft, writeDraft } from '../state/keep'
import { useRpc } from '../state/rpc'
import { t } from '../i18n'

const EMPTY: PhoneAttachment[] = []

/** An on-screen keyboard has no Shift+Enter: there Enter is the only way to
 * make a new line, and the button sends. */
const touchFirst = () => globalThis.matchMedia?.('(pointer: coarse)')?.matches === true

/** The files waiting in a composer, each with remove. */
export function AttachmentChips({ k }: { k: string }) {
  const list = attachments.use((s) => s.by[k] ?? EMPTY)
  if (!list.length) return null
  return (
    <div className="attchips" data-testid="attach-chips">
      {list.map((a) => (
        <span key={a.localId} className={`attchip ${a.status}`} title={a.error ?? a.name}>
          {a.preview ? <img src={a.preview} alt="" /> : <I n={a.desk ? 'monitor' : 'file'} />}
          <span className="nm">{a.name}</span>
          {a.status === 'uploading' && <small>{Math.round(a.progress * 100)}%</small>}
          {a.status === 'error' && <small className="err">{a.error ?? t('composer.failed')}</small>}
          <button type="button" aria-label={t('composer.remove', { name: a.name })} onClick={() => removeAttachment(k, a.localId)}>
            <I n="x" size={12} />
          </button>
        </span>
      ))}
    </div>
  )
}

export function Composer({
  placeholder,
  model,
  modelFor,
  extra,
  plus,
  ctx,
  running,
  onSend,
  top,
  draftKey,
  label = t('composer.message'),
  seed,
  stopFor,
  allowWhileRunning,
  onSteer,
}: {
  /** While running, typed text can still be sent (it queues on the
   * computer); Stop shows when the box is empty. */
  allowWhileRunning?: boolean
  placeholder: string
  /** The model chip; omitted in rooms, where each participant has its own. */
  model?: ComposerModel | null
  modelFor?: string
  extra?: ReactNode
  /** What the "+" sheet adds to and configures (#76): one button, one sheet. */
  plus?: { for: 'home' | 'chat' | 'cowork'; id?: string }
  /** The context ring: only the circle, tapped for the Context window card. */
  ctx?: { pct: number; for: 'home' | 'chat' | 'cowork'; id?: string }
  /** A run is going: the send button becomes Stop… */
  running?: boolean
  onSend: (text: string) => Promise<boolean | void> | boolean | void
  /** Deliver text at the active run's next step instead of queueing it. */
  onSteer?: (text: string) => Promise<boolean | void> | boolean | void
  /** Above the text box (a room's "To" chips). */
  top?: ReactNode
  /** Whose draft this is, where `plus` does not say (a room). */
  draftKey?: string
  label?: string
  /** Text to put in the box (a tapped suggestion); `n` changes per tap. */
  seed?: { text: string; n: number }
  /** What Stop… stops. */
  stopFor?: { kind: string; id: string }
}) {
  // Rooms (with `top`) take no attachments.
  const key = top === undefined ? attachKey(plus ?? { for: 'home' }) : null
  const box = draftKey ?? key ?? 'new'
  const [text, setTextState] = useState(() => readDraft(box))
  const setText = (next: string) => {
    setTextState(next)
    writeDraft(box, next)
  }
  const ref = useRef<HTMLTextAreaElement>(null)
  const settings = useRpc('settings.get', {})
  const newline = touchFirst() || settings.data?.enterNewline === true
  const files = attachments.use((s) => (key ? (s.by[key] ?? EMPTY) : EMPTY))
  const hasFiles = files.some((a) => a.status !== 'error')
  const insert = attachments.use((s) => s.insert)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [text])

  useEffect(() => {
    if (!seed) return
    setText(seed.text)
    ref.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed])

  // An @ reference or "Add to chat" asked for this composer.
  const textRef = useRef(text)
  textRef.current = text
  useEffect(() => {
    if (!insert || insert.key !== box) return
    const cur = textRef.current
    const el = ref.current
    const at = el?.selectionStart ?? cur.length
    const before = cur.slice(0, at)
    const pad = before && !/\s$/.test(before) ? ' ' : ''
    insertInto(el, cur, setText, `${pad}${insert.text} `)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insert?.n])

  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const send = async (steer = false) => {
    const v = text.trim()
    if (sendingRef.current || (running && !allowWhileRunning)) return
    if ((!v && !hasFiles) || (steer && (!running || !onSteer || hasFiles))) return
    sendingRef.current = true
    setSending(true)
    try {
      const sent = await (steer && onSteer ? onSteer(v) : onSend(v))
      // Keep newer text typed while the request was in flight. The page may
      // be another one by now, so the kept draft is what tells.
      if (sent && readDraft(box) === text) setText('')
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  return (
    <div className="composer">
      <div className="cbox">
        {top}
        {key && <AttachmentChips k={key} />}
        <textarea
          ref={ref}
          rows={1}
          placeholder={placeholder}
          aria-label={label}
          value={text}
          enterKeyHint={newline ? 'enter' : 'send'}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const pasted = key ? pastedFiles(key, e.clipboardData, text) : []
            if (!key || !pasted.length) return
            e.preventDefault()
            void addFiles(key, pasted)
          }}
          onKeyDown={(e) => {
            const mod = e.ctrlKey || e.metaKey
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (mod || !newline)) {
              e.preventDefault()
              void send(mod && !!onSteer && !!running)
            }
          }}
        />
        <div className="crow">
          {top === undefined && (
            <button type="button" className="ib" onClick={() => openSheet('plus', plus ?? { for: 'home' })} aria-label={t('composer.options')}>
              <I n="plus" />
            </button>
          )}
          {model !== undefined && (
            <button type="button" className="mp" onClick={() => openSheet('model', { for: modelFor })} data-testid="model-chip">
              {model ? <Avatar id={model.id} name={model.name} provider={model.provider} size={16} /> : <I n="cube" />}
              <span>{model?.name ?? t('chat.chooseModel')}</span>
              <I n="chev" />
            </button>
          )}
          {extra}
          {ctx ? (
            <button
              type="button"
              className="tokr"
              onClick={() => openSheet('tokens', ctx)}
              aria-label={t('composer.contextUsed', { pct: Math.round(ctx.pct) })}
              data-testid="context-ring"
            >
              <span className="ring" style={{ ['--p' as string]: `${Math.min(100, Math.max(0, ctx.pct))}%` }} />
            </button>
          ) : (
            <span className="tok" />
          )}
          <DictateButton
            insert={(words) => insertInto(ref.current, text, setText, words)}
          />
          {running && allowWhileRunning && onSteer && (
            <button
              type="button"
              className="btn ghost"
              aria-label={t('composer.steerRun')}
              title={hasFiles ? t('composer.steerFilesHint') : t('composer.steerHint')}
              disabled={sending || !text.trim() || hasFiles}
              onClick={() => void send(true)}
            >
              <I n="steer" size={16} />{t('composer.steer')}
            </button>
          )}
          {running && !(allowWhileRunning && (text.trim() || hasFiles)) ? (
            <button type="button" className="send stop" onClick={() => openSheet('stop', stopFor)} aria-label={t('composer.stop')}>
              <I n="sq" />
            </button>
          ) : (
            <button
              type="button"
              className={`send${text.trim() || hasFiles ? '' : ' off'}`}
              disabled={sending || (!text.trim() && !hasFiles)}
              onClick={() => void send()}
              aria-label={running && allowWhileRunning ? t('composer.queue') : t('composer.send')}
            >
              {sending ? <I n="loader" spin /> : <I n="up" />}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
