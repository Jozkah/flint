import { describe, expect, it } from 'vitest'

import { plainTools } from '../model/plainTools'
import { campaignToolSchemas } from '../campaignToolSchemas'

const BOUNDED = ['minLength', 'maxLength', 'minItems', 'maxItems']

type Offered = { type: 'function'; name: string; description?: string; inputSchema: unknown }

/** The tools as they leave for the server when these are offered. */
async function sent(tools: Offered[]): Promise<Offered[]> {
  let left: Offered[] = []
  const model = {
    doStream: async (params: { tools: Offered[] }) => {
      left = params.tools
      return { stream: new ReadableStream() }
    },
  }
  await plainTools().wrapStream!({ params: { prompt: [], tools }, model } as never)
  return left
}

function boundedKeys(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => boundedKeys(n, found))
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (BOUNDED.includes(key) && typeof value === 'number') found.push(key)
      boundedKeys(value, found)
    }
  }
  return found
}

describe('the tools of a request', () => {
  it('leave without the repetition bounds llama.cpp cannot compile, built-in ones too', async () => {
    const tools = campaignToolSchemas().map(
      ({ name, description, parameters }): Offered => ({
        type: 'function',
        name,
        description,
        inputSchema: parameters,
      })
    )
    expect(tools.flatMap((tool) => boundedKeys(tool.inputSchema)).length).toBeGreaterThan(0)

    const after = await sent(tools)
    expect(after.map(({ name }) => name)).toEqual(tools.map(({ name }) => name))
    expect(after.flatMap((tool) => boundedKeys(tool.inputSchema))).toEqual([])
  })

  it('keep everything else', async () => {
    const tool: Offered = {
      type: 'function',
      name: 't',
      description: 'd',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'string', maxLength: 8000, description: 'x' } },
      },
    }
    expect(await sent([tool])).toEqual([
      {
        ...tool,
        inputSchema: { type: 'object', properties: { a: { type: 'string', description: 'x' } } },
      },
    ])
  })
})
