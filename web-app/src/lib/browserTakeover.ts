/**
 * The user driving Flint's own browser (the `browser` tool) by hand. What they
 * do goes to that browser and nowhere else; its rules hold for them as well
 * (`browser/takeover.rs`). A refusal is thrown as a `BrowserRefusal`.
 */
import { invokeCommand as invoke } from '@/lib/backend'
import type { BrowserInput } from '@/lib/browserInput'

export type BrowserRefusal =
  | { code: 'outside'; allowed: string[] }
  | { code: 'tooManyTabs'; most: number }
  | { code: 'ended' | 'notInControl' | 'notAnAddress' | 'unreachable' | 'download' | 'failed' }

export type BrowserListOption = { label: string; group: string; disabled: boolean; selected: boolean }

/** What the page wants from the user before it goes on. The words are the page's. */
export type BrowserPrompt =
  | { kind: 'dialog'; seq: number; dialog: string; message: string; text: string }
  | { kind: 'list'; x: number; y: number; width: number; height: number; options: BrowserListOption[] }

export type BrowserAction =
  | { type: 'go'; url: string }
  | { type: 'back' | 'forward' | 'reload' | 'newTab' }
  | { type: 'switchTab' | 'closeTab'; id: string }
  | { type: 'answer'; accept: boolean; text?: string }
  | { type: 'pick'; index?: number }
  | { type: 'copy'; cut: boolean }

/** Take the browser of a run over (`user`), or hand it back. */
export const controlAgentBrowser = (run: string, user: boolean) =>
  invoke<void>('browser_tool_control', { run, user })

export const sendAgentBrowserInput = (run: string, events: BrowserInput[]) =>
  invoke<void>('browser_tool_input', { run, events })

/** The text, for `copy`; nothing otherwise. */
export const actInAgentBrowser = (run: string, action: BrowserAction) =>
  invoke<string | null>('browser_tool_act', { run, action })

type Translate = (key: string, values?: Record<string, unknown>) => string

/** Why something was not done, in the user's words. Empty when there is nothing to say. */
export function refusalText(why: unknown, t: Translate): string {
  const refusal = (why && typeof why === 'object' ? why : { code: 'failed' }) as BrowserRefusal
  switch (refusal.code) {
    case 'outside':
      return t('browser-agent:window.outside', { allowed: refusal.allowed.join(', ') })
    case 'tooManyTabs':
      return t('browser-agent:window.tooManyTabs', { most: refusal.most })
    case 'notAnAddress':
      return t('browser-agent:window.notAddress')
    case 'unreachable':
      return t('browser-agent:window.unreachable')
    case 'download':
      return t('browser-agent:window.download')
    case 'ended':
      return t('browser-agent:window.ended')
    // The pill says who has control; a click that came a moment late needs no words.
    case 'notInControl':
      return ''
    default:
      return t('browser-agent:window.failed')
  }
}
