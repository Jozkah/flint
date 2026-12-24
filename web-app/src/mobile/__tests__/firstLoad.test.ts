import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { getLanguage, setLanguage, t } from '../i18n'
import { workerWords } from '../sw/words'
import { stopLabel } from '../ui/effort'
import { durationText, phaseLabel } from '../ui/words'
import de from '../../locales/de-DE/mobile.json'

const SRC = resolve(__dirname, '../..')
const MOBILE = join(SRC, 'mobile')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sources(full)
    return /\.tsx?$/.test(name) ? [full] : []
  })
}

function file(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(from), spec) : null
  if (!base) return null
  const all = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]
  return all.find((f) => existsSync(f) && statSync(f).isFile()) ?? null
}

/** Every source file the phone page can load, each with the way it got in. */
function reached(): Map<string, string> {
  const from = new Map<string, string>()
  const queue = sources(MOBILE)
  for (const f of queue) from.set(f, relative(SRC, f))
  for (let f = queue.shift(); f; f = queue.shift()) {
    if (!/\.tsx?$/.test(f)) continue
    const code = readFileSync(f, 'utf8')
    for (const m of code.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
      const next = file(f, m[1])
      if (!next || from.has(next)) continue
      from.set(next, `${from.get(f)} > ${relative(SRC, next)}`)
      queue.push(next)
    }
  }
  return from
}

afterEach(async () => {
  await setLanguage('en')
  vi.doUnmock('../i18n')
  vi.doUnmock('../main')
  vi.resetModules()
})

describe('what the phone page loads', () => {
  it('carries none of the desktop app’s words', () => {
    const paths = [...reached()].map(([f, how]) => [relative(SRC, f).replace(/\\/g, '/'), how.replace(/\\/g, '/')])
    expect(paths.length).toBeGreaterThan(100)
    expect(paths.filter(([f]) => f.startsWith('i18n/')).map(([, how]) => how)).toEqual([])
    expect(paths.filter(([f]) => f.startsWith('locales/') && f !== 'locales/en/mobile.json').map(([, how]) => how)).toEqual([])
  })

  it('loads a language when it is the one to show', async () => {
    expect(getLanguage()).toBe('en')
    const loading = setLanguage('de')
    expect(getLanguage()).toBe('en')
    await loading
    expect(getLanguage()).toBe('de-DE')
    expect(t('archive.title')).toBe(de.archive.title)
  })

  it('has the language ready before the app is read', async () => {
    const order: string[] = []
    vi.resetModules()
    vi.doMock('../i18n', () => ({
      resolveLanguage: () => 'de-DE',
      setLanguage: async (l: string) => {
        await Promise.resolve()
        order.push(`words ${l}`)
      },
    }))
    vi.doMock('../main', () => (order.push('app'), {}))
    await import('../start')
    await vi.waitFor(() => expect(order).toEqual(['words de-DE', 'app']))
  })

  it('starts in English when the language cannot be loaded', async () => {
    const order: string[] = []
    vi.resetModules()
    vi.doMock('../i18n', () => ({ resolveLanguage: () => 'de-DE', setLanguage: () => Promise.reject(new Error('gone')) }))
    vi.doMock('../main', () => (order.push('app'), {}))
    await import('../start')
    await vi.waitFor(() => expect(order).toEqual(['app']))
  })
})

describe('the notification worker', () => {
  it('keeps every word it uses, and only those', () => {
    const used = sources(join(MOBILE, 'sw'))
      .flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/(?<![\w.])t\(\s*['"`]([\w.]+)/g)])
      .map((m) => m[1].replace(/\.$/, ''))
    expect(used.length).toBeGreaterThan(3)
    const kept = workerWords(de)
    const at = (tree: unknown, key: string) => key.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], tree)
    for (const key of used) expect([key, at(kept, key)]).toEqual([key, at(de, key)])
    expect(JSON.stringify(kept).length).toBeLessThan(1500)
  })
})

describe('words the phone used to show in English only', () => {
  it('follow the language', async () => {
    expect([stopLabel('off'), stopLabel('low'), stopLabel('xhigh')]).toEqual(['Off', 'Low', 'XHigh'])
    expect([phaseLabel('sampling'), phaseLabel('nonsense')]).toEqual(['Drawing', 'Working'])
    expect([durationText(3400), durationText(80_000), durationText(120_000)]).toEqual(['3s', '1m 20s', '2m'])
    await setLanguage('de')
    expect([stopLabel('low'), stopLabel('xhigh')]).toEqual(['Niedrig', 'Sehr hoch'])
    expect([phaseLabel('sampling'), phaseLabel('nonsense')]).toEqual(['Wird gezeichnet', 'In Arbeit'])
    expect([durationText(3400), durationText(80_000)]).toEqual(['3 s', '1 min 20 s'])
  })
})
