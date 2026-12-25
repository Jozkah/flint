import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { allowProxy } from './build-ios-shell.mjs'

// The iOS shell reuses the phone page, whose CSP `web-app/vite.mobile.config.ts`
// writes, and rewrites its connect-src. The policy is read from that config's
// source: these tests run without a build.
const config = readFileSync(new URL('../web-app/vite.mobile.config.ts', import.meta.url), 'utf8')
const list = /const CSP = \[([\s\S]*?)\]\.join\('; '\)/.exec(config)?.[1] ?? ''
const directives = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])
const page = (csp) => `<meta http-equiv="Content-Security-Policy" content="${csp.join('; ')}" />`
const policy = (html) => /content="([^"]*)"/.exec(html)[1].split('; ')

// REST goes to the shell's proxy at `http://127.0.0.1:<port>` and the events
// WebSocket to the same place (core/thin_client.rs, src/mobile/main.tsx).
test('the iOS page reaches the loopback proxy and nothing else', () => {
  assert.ok(directives.some((d) => d.startsWith('connect-src ')), 'no connect-src in vite.mobile.config.ts')
  assert.deepEqual(
    policy(allowProxy(page(directives))),
    directives.map((d) =>
      d.startsWith('connect-src ') ? "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*" : d
    )
  )
})

test('a page with another connect-src is refused, not passed through', () => {
  for (const connect of ["connect-src 'self' https:", "connect-src 'self' ws: wss:", "connect-src 'none'"]) {
    const other = directives.map((d) => (d.startsWith('connect-src ') ? connect : d))
    assert.throws(() => allowProxy(page(other)), /the page CSP changed/, connect)
  }
})
