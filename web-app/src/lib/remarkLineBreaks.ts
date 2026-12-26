import type { Break, Root, Text } from 'mdast'
import { SKIP, visit } from 'unist-util-visit'

/**
 * A line of what a person typed is a line on screen. Markdown runs the lines
 * of a paragraph together, which is right for text wrapped at some width but
 * made one long line of an address or a short list without markers.
 */
export function remarkLineBreaks() {
  return (tree: Root) =>
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || index === undefined || !node.value.includes('\n')) return
      const lines = node.value.split('\n').flatMap((value, i): (Text | Break)[] => [
        ...(i > 0 ? [{ type: 'break' as const }] : []),
        ...(value ? [{ type: 'text' as const, value }] : []),
      ])
      parent.children.splice(index, 1, ...lines)
      return [SKIP, index + lines.length]
    })
}
