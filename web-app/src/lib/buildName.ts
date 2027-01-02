/**
 * The version with what tells this build from others that carry the same one:
 * every release candidate and nightly of 1.2.0 calls itself 1.2.0, so nobody
 * could see which of them was installed.
 */
export function buildName(version: string, tag: string, commit: string): string {
  const name = `v${version}`
  if (tag === name) return name
  const build = tag || commit.slice(0, 7)
  return build ? `${name} (${build})` : name
}
