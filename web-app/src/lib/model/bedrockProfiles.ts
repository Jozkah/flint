/**
 * The other names of a model on Amazon Bedrock.
 *
 * Nearly every newer model there answers only to the name of an inference
 * profile, `eu.anthropic.claude-sonnet-5-5`, and refuses the plain one that
 * Amazon's catalogue and Flint's own list give, on every message. A profile
 * spreads the requests over the regions of one part of the world, and which
 * ones exist differs by model and region, so the refusal is what tells.
 */

import { memoryOf } from './serverQuirks'

const WANTS_A_PROFILE = /on-demand throughput isn.t supported/i
const NO_SUCH_NAME = /model identifier is invalid/i

/** The parts of the world a region belongs to, the closest first. `apac` is of older models. */
const PARTS: [region: RegExp, names: string[]][] = [
  [/^us-/, ['us']],
  [/^ca-/, ['ca']],
  [/^eu-/, ['eu']],
  [/^ap-northeast-[13]$/, ['jp', 'apac']],
  [/^ap-southeast-[246]$/, ['au', 'apac']],
  [/^ap-south-/, ['in', 'apac']],
  [/^ap-/, ['apac']],
]

/**
 * Sends a request for a model that wants a profile to the one for the
 * endpoint's own part of the world. The `global` one may take the conversation
 * anywhere, so that is for the user to pick, by its name.
 *
 * Belongs outside the signing, which covers the address.
 */
export function throughProfile(
  base: typeof globalThis.fetch,
  { region, baseUrl, modelId }: { region: string; baseUrl: string; modelId: string }
): typeof globalThis.fetch {
  const known = memoryOf<string>('bedrockProfile', baseUrl, modelId)
  const path = (name: string) => `/model/${encodeURIComponent(name)}/`
  const refusedFor = async (response: Response, words: RegExp) =>
    response.status === 400 && words.test(await response.clone().text())

  return async (input, init) => {
    const ask = (name: string) =>
      base(String(input).replace(path(modelId), () => path(name)), init)

    const response = await ask(known.get() ?? modelId)
    if (known.get() || !(await refusedFor(response, WANTS_A_PROFILE))) return response
    for (const part of PARTS.find(([of]) => of.test(region))?.[1] ?? []) {
      const name = `${part}.${modelId}`
      const answer = await ask(name)
      if (await refusedFor(answer, NO_SUCH_NAME)) continue
      known.set(name)
      return answer
    }
    return response
  }
}
