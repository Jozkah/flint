import { describe, expect, it } from 'vitest'
import { contrastRatio } from '@/lib/accent'
import { ICONS } from '@/components/ui/icons.data'
import css from './tokens.css?raw'

const light = (name: string) =>
  new RegExp(String.raw`:root\s*\{[\s\S]*?--${name}:\s*(#[0-9A-Fa-f]{6})`).exec(css)![1]

describe('light theme text tokens', () => {
  it('keeps subtle-foreground (section labels) readable on the page, cards and wells', () => {
    const subtle = light('subtle-foreground')
    for (const surface of ['background', 'card', 'muted'])
      expect(contrastRatio(subtle, light(surface))).toBeGreaterThanOrEqual(4.5)
  })
})

describe('warm dark duotone icons', () => {
  /** What `invert(1) hue-rotate(180deg)` (the `.dark .ic` filter) paints. */
  const inverted = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => 255 - parseInt(hex.slice(i, i + 2), 16))
    const grey = 0.213 * r + 0.715 * g + 0.072 * b
    return [r, g, b].map((v) => Math.round(2 * grey - v))
  }

  it('recolours every slate line in the icon set to a warm grey', () => {
    const markup = Object.values(ICONS).join('')
    // Slate: a bluish grey, as opposed to the neutral fills and the colours.
    const slate = [...new Set(markup.match(/(?:stroke|fill)='#[0-9A-F]{6}'/g))].filter((attr) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(attr.slice(attr.indexOf('#')).slice(i, i + 2), 16))
      return b > r && g >= r && b - r <= 40 && b < 200
    })
    expect(slate.length).toBeGreaterThan(0)
    for (const attr of slate) {
      const rule = css.slice(css.indexOf(`.dark.warm .ic [${attr}]`))
      expect(css, attr).toContain(`.dark.warm .ic [${attr}]`)
      const [r, g, b] = inverted(/(?:stroke|fill):\s*(#[0-9A-F]{6})/.exec(rule)![1])
      expect(r, attr).toBeGreaterThan(g)
      expect(g, attr).toBeGreaterThan(b)
    }
  })
})
