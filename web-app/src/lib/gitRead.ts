/**
 * `git_read`: the local reads of the `git` tool, for a child that may change
 * nothing.
 *
 * What it runs is decided in Rust (`tools/git_read.rs`), which refuses
 * everything but a local read before Git starts. Here is only who is given
 * it: a child whose own allowlist names it, of a parent that holds `git`. The
 * parent itself is never offered it, since `git` does the same and more.
 */
import { jsonSchema, type Tool } from 'ai'
import { GIT_TOOL_NAME } from '@/lib/gitTool'

export const GIT_READ_TOOL_NAME = 'git_read'

type ToolSchema = {
  function: { name: string; description: string; parameters: unknown }
}

let schema: ToolSchema | undefined

/**
 * Keep what the backend advertises for children, apart from the list agents
 * are given. Kept until the next answer: a run whose tool set is already built
 * does not ask again.
 */
export function recordChildSchemas(schemas: ToolSchema[] | undefined): void {
  schema = schemas?.find((s) => s.function.name === GIT_READ_TOOL_NAME)
}

/** The set a parent's children are narrowed from, with `git_read` when the parent holds `git`. */
export function withGitRead(
  tools: Record<string, Tool>,
  parentHoldsGit = GIT_TOOL_NAME in tools
): Record<string, Tool> {
  if (!schema || !parentHoldsGit) return tools
  return {
    ...tools,
    [GIT_READ_TOOL_NAME]: {
      description: schema.function.description,
      inputSchema: jsonSchema(schema.function.parameters as Record<string, unknown>),
    } as Tool,
  }
}
