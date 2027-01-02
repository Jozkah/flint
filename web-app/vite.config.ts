import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import packageJson from './package.json'
import { execSync } from 'node:child_process'

// The commit this build is made from: CI provides it, a local build asks git.
// Empty when neither is available; the update check then reports unknown.
function buildCommit(): string {
  const fromCi = process.env.GITHUB_SHA?.trim()
  if (fromCi) return fromCi
  try {
    return execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return ''
  }
}
const host = process.env.TAURI_DEV_HOST

// https://vite.dev/config/
export default defineConfig(({ command }) => {
  return {
    plugins: [
      TanStackRouterVite({
        target: 'react',
        autoCodeSplitting: true,
        routeFileIgnorePattern: '.((test).ts)|test-page',
      }),
      react(),
      tailwindcss(),
      nodePolyfills({
        include: ['path'],
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        // The dev server pre-bundles @tabler/icons-react into ~6000 chunks and
        // the browser then fetches every one of them before the first screen
        // (30-45 s cold, and it looks like a hung splash). The package's own
        // flat ESM entry is one file. Dev only; the production bundle
        // tree-shakes either way.
        ...(command === 'serve'
          ? {
              '@tabler/icons-react': path.resolve(
                __dirname,
                './node_modules/@tabler/icons-react/dist/esm/icons/index.mjs'
              ),
            }
          : {}),
        '@janhq/assistant-extension': path.resolve(__dirname, '../extensions/assistant-extension/dist/index.js'),
        '@janhq/conversational-extension': path.resolve(__dirname, '../extensions/conversational-extension/dist/index.js'),
        '@janhq/llamacpp-extension': path.resolve(__dirname, '../extensions/llamacpp-extension/dist/index.js'),
        '@janhq/mlx-extension': path.resolve(__dirname, '../extensions/mlx-extension/dist/index.js'),
        '@janhq/rag-extension': path.resolve(__dirname, '../extensions/rag-extension/dist/index.js'),
        '@janhq/vector-db-extension': path.resolve(__dirname, '../extensions/vector-db-extension/dist/index.js'),
        // The browser build has no Tauri bridge: extension and plugin calls to
        // `invoke` are answered by the Flint server instead.
        ...(process.env.IS_WEB_APP === 'true'
          ? {
              '@tauri-apps/api/core': path.resolve(__dirname, './src/lib/tauriBridgeShim.ts'),
              '@tauri-apps/api/event': path.resolve(__dirname, './src/lib/tauriEventShim.ts'),
              '@tauri-apps/api/path': path.resolve(__dirname, './src/lib/tauriPathShim.ts'),
              // The extension copy that leaves the Tauri packages external, so
              // the stand-ins above apply to it.
              '@janhq/llamacpp-extension': path.resolve(__dirname, '../extensions/llamacpp-extension/dist/index.web.js'),
            }
          : {}),
      },
    },
    optimizeDeps: {
      // Extensions are prebuilt, self-contained ESM dist bundles. Excluding them
      // stops Vite's dev dep-optimizer from crawling/re-bundling them mid-boot,
      // which otherwise invalidates the in-flight dynamic import of the service
      // hub and surfaces as "Importing a module script failed" on cold start.
      exclude: [
        '@janhq/assistant-extension',
        '@janhq/conversational-extension',
        '@janhq/llamacpp-extension',
        '@janhq/mlx-extension',
        '@janhq/rag-extension',
        '@janhq/vector-db-extension',
      ],
    },
    define: {
      IS_TAURI: JSON.stringify(process.env.IS_TAURI === 'true'),
      IS_DEV: JSON.stringify(process.env.IS_DEV),
      IS_WEB_APP: JSON.stringify(process.env.IS_WEB_APP === 'true'),
      IS_MACOS: JSON.stringify(
        process.env.TAURI_ENV_PLATFORM?.includes('darwin') ?? false
      ),
      IS_WINDOWS: JSON.stringify(
        process.env.TAURI_ENV_PLATFORM?.includes('windows') ?? false
      ),
      IS_LINUX: JSON.stringify(
        process.env.TAURI_ENV_PLATFORM?.includes('linux') ?? false
      ),
      IS_IOS: JSON.stringify(
        process.env.TAURI_ENV_PLATFORM?.includes('ios') ?? false
      ),
      IS_ANDROID: JSON.stringify(
        process.env.TAURI_ENV_PLATFORM?.includes('android') ?? false
      ),
      PLATFORM: JSON.stringify(process.env.TAURI_ENV_PLATFORM),

      VERSION: JSON.stringify(packageJson.version),
      BUILD_COMMIT: JSON.stringify(buildCommit()),
      // The release this is built for, as the workflow names it.
      BUILD_TAG: JSON.stringify(process.env.FLINT_RELEASE_TAG?.trim() ?? ''),

    },

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent vite from obscuring rust errors
    clearScreen: false,
    // The app is served from disk inside the desktop shell, so bundle size is
    // not a download cost. The largest chunks are the route tree and mermaid
    // (itself loaded on demand).
    build: {
      chunkSizeWarningLimit: 2500,
    },
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      port: 1420,
      strictPort: true,
      // Transform the start-up graph as soon as the server is up, so the
      // window's first load (which opens a moment later) finds it done instead
      // of waiting on ~1300 cold transforms, one browser request at a time.
      warmup: {
        clientFiles: ['./src/main.tsx', './src/routes/__root.tsx', './src/shell/MainRoot.tsx'],
      },
      host: host || false,
      hmr: host
        ? {
            protocol: 'ws',
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        // 3. tell vite to ignore watching `src-tauri`
        ignored: [
          '**/src-tauri/**',
          // Test files are not part of the app graph; editing one made vite
          // full-reload the webview.
          '**/__tests__/**',
          '**/*.test.{ts,tsx}',
        ],
        // Polling re-stats every watched file ten times a second (~0.8 of a
        // core, for ever, competing with the transforms the window is waiting
        // on). Native file events work on a local disk; set FLINT_VITE_POLL=1
        // for a network or virtual file system that does not report changes.
        usePolling: process.env.FLINT_VITE_POLL === '1',
      },
    },
  }
})
