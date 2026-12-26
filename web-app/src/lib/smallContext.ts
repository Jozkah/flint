/**
 * Small-context mode: leaner defaults for a model whose window is small.
 *
 * Many local models run with 32K-50K of context, and the fixed parts of a
 * request (system prompt, skills list, memory, tool schemas) then take a real
 * share of it. In this mode a chat sends compact variants of those parts. Every
 * safety and behaviour rule stays; prose, examples and optional extras go.
 * Approvals and the sandbox are not touched. Settings > Context: Auto (on at or
 * below 64K), Always, Never.
 */
export type SmallContextMode = 'auto' | 'always' | 'never'

/** Auto turns the mode on for a window at or below this. */
export const SMALL_CONTEXT_WINDOW = 65_536

/**
 * At or below this even the core tools of a Cowork run are too much: with the
 * instructions they take 7,400 tokens, which leaves an 8K model nothing to work in.
 */
export const TINY_CONTEXT_WINDOW = 12_288

/** How small a model's window is, where the rules for small windows apply. */
export type SmallWindow = 'small' | 'tiny'

/** Characters of memory a small-context chat injects (the default is 2048). */
export const SMALL_CONTEXT_MEMORY_CHARS = 1024

/** Whether small-context mode applies to a window; an unknown one (0) only when forced. */
export function smallContextActive(
  mode: SmallContextMode | undefined,
  windowTokens: number | null | undefined
): boolean {
  if (mode === 'always') return true
  if (mode === 'never') return false
  return !!windowTokens && windowTokens > 0 && windowTokens <= SMALL_CONTEXT_WINDOW
}

export function smallWindowOf(
  mode: SmallContextMode | undefined,
  windowTokens: number | null | undefined
): SmallWindow | undefined {
  if (!smallContextActive(mode, windowTokens)) return undefined
  return windowTokens && windowTokens <= TINY_CONTEXT_WINDOW ? 'tiny' : 'small'
}
