// Lays out the phone client as the iOS shell's frontend.
//
// The client is built for the desktop's listener, where it lives under `/m/`
// (`web-app/vite.mobile.config.ts`, output `src-tauri/resources/mobile`). The
// shell serves it from the app bundle instead: `index.html` at the root, and
// everything the page references under `/m/`, so asset URLs resolve unchanged.
// The page's CSP also has to allow the shell's loopback proxy.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The page's whole directive, up to its `;`: a wider one must not match.
const CONNECT = "connect-src 'self';"
// REST and the events WebSocket both go to the proxy. The wildcard port is
// deliberate: the shell chooses the proxy port at runtime, so it is not known
// at build time to pin here.
const SHELL_CONNECT = "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*;"

/** The page with its CSP opened to the shell's loopback proxy. */
export function allowProxy(html) {
  if (!html.includes(CONNECT)) {
    throw new Error('the page CSP changed; update CONNECT in this script')
  }
  return html.replace(CONNECT, SHELL_CONNECT)
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const src = join(root, 'src-tauri', 'resources', 'mobile')
  const out = join(root, 'web-app', 'dist-ios')

  if (!existsSync(join(src, 'index.html'))) {
    console.error(`build-ios-shell: ${src} has no index.html; run \`yarn build:mobile\` first`)
    process.exit(1)
  }

  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  cpSync(src, join(out, 'm'), { recursive: true })

  let html = readFileSync(join(src, 'index.html'), 'utf8')
  try {
    html = allowProxy(html)
  } catch (e) {
    console.error(`build-ios-shell: ${e.message}`)
    process.exit(1)
  }
  // Visible until React renders: a blank screen cannot tell "page did not load"
  // from "script threw", this can.
  html = html.replace(
    '<div id="root"></div>',
    '<div id="root"><p id="boot" style="font:16px -apple-system,sans-serif;text-align:center;margin-top:30vh;color:#888">Starting Flint…</p></div>'
  )
  writeFileSync(join(out, 'index.html'), html)
  console.log(`build-ios-shell: wrote ${out}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
