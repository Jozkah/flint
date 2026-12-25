// Loaded first by every Node program in Flint's Windows sandbox, see node_sandbox.rs.
'use strict'
const fs = require('fs')
const path = require('path')

try {
  process.dlopen({ exports: {} }, path.join(__dirname, 'node-sandbox.node'))
} catch {
  // Another processor's Node: it works as far as the sandbox lets it.
}

// Looking for links, Node reads every folder from the drive on, and the sandbox
// may not read the ones above its own. The system's way needs only the last.
const refused = (error) => error && (error.code === 'EPERM' || error.code === 'EACCES')
const { realpath, realpathSync } = fs

fs.realpathSync = Object.assign(function (file, options) {
  try {
    return realpathSync(file, options)
  } catch (error) {
    if (!refused(error)) throw error
    try {
      return realpathSync.native(file, options)
    } catch (again) {
      throw refused(again) ? error : again
    }
  }
}, realpathSync)

fs.realpath = Object.assign(function (file, options, callback) {
  if (typeof options === 'function') return fs.realpath(file, undefined, options)
  realpath(file, options, (error, real) => {
    if (!refused(error)) return callback(error, real)
    realpath.native(file, options, (failed, real) => (failed ? callback(refused(failed) ? error : failed) : callback(null, real)))
  })
}, realpath)

// `--preserve-symlinks`, without which Node could not load this file here, also has
// it look for the packages of a linked folder next to the link. pnpm links every
// package, and theirs are next to the folder itself.
const Module = require('module')
const linked = (dir) => {
  for (let up = dir; ; dir = up) {
    if (fs.existsSync(path.join(dir, 'node_modules', '.pnpm'))) return true
    up = path.dirname(dir)
    if (up === dir) return false
  }
}

if (linked(process.cwd()) || (process.argv[1] && linked(path.dirname(path.resolve(process.argv[1]))))) {
  const folders = new Map()
  const real = (file) => {
    const dir = path.dirname(file)
    if (!folders.has(dir)) {
      let to = dir
      try {
        to = realpathSync.native(dir)
      } catch {
        // Not a folder of its own right: the name stays as it is.
      }
      folders.set(dir, to.toLowerCase() === dir.toLowerCase() ? dir : to)
    }
    return path.join(folders.get(dir), path.basename(file))
  }
  const { _findPath } = Module
  Module._findPath = function (request, paths, isMain) {
    const file = _findPath.call(this, request, paths, isMain)
    return file && !isMain ? real(file) : file
  }
  if (Module.registerHooks) {
    const { fileURLToPath, pathToFileURL } = require('url')
    Module.registerHooks({
      resolve(specifier, context, next) {
        const found = next(specifier, context)
        if (!found.url.startsWith('file:') || context.conditions?.includes('require')) return found
        const url = new URL(found.url)
        const { href } = pathToFileURL(real(fileURLToPath(url)))
        return { ...found, url: href + url.search + url.hash }
      },
    })
  }
}

Module.syncBuiltinESMExports()
