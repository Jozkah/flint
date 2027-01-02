/** The result of a call that the run was stopped before. */
export const STOPPED_BEFORE = 'Not run: the run was stopped before this call started.'

/**
 * Whether a call was asked for and never started, because the run was stopped or
 * steered first. It is no result of the tool, so it must not read as one that
 * failed.
 */
export const neverRan = (result: string | undefined): boolean =>
  result !== undefined && /^Not run(:| because)/.test(result)
