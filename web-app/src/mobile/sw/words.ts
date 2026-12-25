// The service worker is one file with no imports, so it holds every language it
// may speak. It says only a few things: the build (vite.mobile.config.ts) leaves
// just these words of each language in it.

type Tree = { [key: string]: string | Tree }

const USED = ['push.defaultTitle', 'common.allowOnce', 'common.deny', 'sw']

/** The part of a language's phone words the worker uses. */
export function workerWords(all: Tree): Tree {
  const out: Tree = {}
  for (const key of USED) {
    const path = key.split('.')
    const last = path.pop()!
    let from: string | Tree | undefined = all
    let to = out
    for (const part of path) {
      from = typeof from === 'object' ? from[part] : undefined
      to = (to[part] ??= {}) as Tree
    }
    const words = typeof from === 'object' ? from[last] : undefined
    if (words !== undefined) to[last] = words
  }
  return out
}
