import { cn } from '@/lib/utils'

/**
 * Flint's own small drawings: what a flint is for. One stroke weight, open
 * lines, a little uneven, as if sketched.
 */
const DRAWINGS = {
  arrowhead: [
    'M16.2 3.200c2.900 4.900 6.900 11 7.900 16.900l-5 1.600.9 6.100h-7.900l1-6.100-5.200-1.500c1.200-6.100 5.300-12.200 8.300-17Z',
    'M16.300 9.100l-.3 11.600M12.300 15.600l3.700 2.300 3.500-2.600',
  ],
  flame: [
    'M16.100 3.900c.8 5.100 7 7.700 7 14.300a7.100 7.100 0 0 1-14.200-.1c0-3 1.600-4.700 3.100-6.100.4 2 1.400 3.100 2.500 3.500-.7-4.400 0-8.500 1.600-11.600Z',
    'M16 25.300c-1.900-.1-3.100-1.300-3-3.100.1-1.800 1.700-2.700 3.100-4.600 1.300 1.900 2.900 2.800 2.900 4.500 0 1.900-1.200 3.100-3 3.200Z',
  ],
  stone: [
    'M5.800 20.900l3.100-9.100 7.200-5.900 8 5.100 3 9.100-6.100 6H10.900l-5.100-5.200Z',
    'M8.900 11.800l7.200 4.300 8-5.100M16.100 16.100l-1.200 10M16.100 16.100l11 4',
  ],
  match: [
    'M6.800 26.200 19.700 10.600',
    'M19.300 11c-.9-2 .7-4 2.800-3.300 2 .8 1.900 3.300 0 4-1 .4-2.100.1-2.800-.7Z',
    'M26.300 5.700l1.600-1.700M27.700 10.300l2.200.2M22.100 4.200l-.2-2.200',
  ],
  lantern: [
    'M12 8.100h8l2.100 4.100-.2 10.700c0 1.200-.8 2-2 2h-7.900c-1.200 0-2-.8-2-2V12.200l2-4.100Z',
    'M12.900 8.100c-.2-5.200 6.400-5.100 6.200 0M10 12.200h12.100',
    'M16.100 14.300c1.400 2 2.500 2.900 2.400 4.700-.1 1.500-1.100 2.500-2.500 2.500s-2.500-1-2.500-2.500c0-1.800 1.200-2.700 2.600-4.700Z',
  ],
  campfire: [
    'M6.700 25.700l18.500-4.900M6.900 20.600l18.400 5.300',
    'M16.100 4.200c.7 3.600 5.100 5.100 5 9.700-.1 2.900-2.200 4.900-5.100 4.900s-5-2-5-4.900c0-2.200 1-3.300 2.100-4.300.3 1.400.9 2.100 1.700 2.400-.5-3 .2-5.700 1.300-7.800Z',
  ],
  peaks: [
    'M3.100 25.100 12.200 9.900l5 8 2.900-3.900 8.900 11.100H3.100Z',
    'M9.300 14.700l2.700 1.700 2.300-2.800M23 17.700l-2.100 1.700-1.900-1.700',
  ],
  compass: [
    'M16.100 5.100c6 0 10.900 4.900 10.800 11-.1 5.900-4.900 10.800-10.900 10.800S5.100 22 5.100 16 10 5.100 16.100 5.100Z',
    'M20.700 11.300l-2.900 6.500-6.500 2.900 2.900-6.500 6.500-2.900Z',
  ],
  spark: [
    'M16 5.900l.1 5M16 21l-.1 5.200M5.900 16.100l5-.1M21 16l5.200.1M9.400 9.500l2.700 2.600M20 20l2.600 2.500M22.700 9.400l-2.700 2.700M12 20l-2.600 2.700',
  ],
} satisfies Record<string, string[]>

/** Where they lie: per cent of the page, size in px, a slight turn. `roomy` ones need the space. */
const SCATTER: Array<{
  of: keyof typeof DRAWINGS
  x: number
  y: number
  size: number
  turn: number
  roomy?: boolean
}> = [
  { of: 'arrowhead', x: 9, y: 18, size: 36, turn: -16 },
  { of: 'spark', x: 33, y: 11, size: 22, turn: 6, roomy: true },
  { of: 'match', x: 64, y: 17, size: 30, turn: 4, roomy: true },
  { of: 'lantern', x: 89, y: 16, size: 36, turn: 7 },
  { of: 'flame', x: 22, y: 39, size: 27, turn: -7, roomy: true },
  { of: 'spark', x: 79, y: 37, size: 20, turn: -10, roomy: true },
  { of: 'peaks', x: 93, y: 53, size: 34, turn: -2, roomy: true },
  { of: 'compass', x: 7, y: 57, size: 30, turn: 9, roomy: true },
  { of: 'campfire', x: 14, y: 84, size: 36, turn: -3 },
  { of: 'stone', x: 33, y: 80, size: 27, turn: 10, roomy: true },
  { of: 'spark', x: 52, y: 90, size: 20, turn: 0, roomy: true },
  { of: 'match', x: 70, y: 78, size: 27, turn: -24, roomy: true },
  { of: 'stone', x: 90, y: 85, size: 34, turn: -8 },
]

/** The drawings around the clock. Decoration only: nothing to read, nothing to click. */
export function StartDrawings() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 text-muted-foreground/45">
      {SCATTER.map(({ of, x, y, size, turn, roomy }, i) => (
        <svg
          key={i}
          viewBox="0 0 32 32"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.4 * (32 / size)}
          strokeLinecap="round"
          strokeLinejoin="round"
          className={cn(
            'absolute motion-safe:animate-fade-in',
            roomy && 'hidden @min-[30rem]/start:block'
          )}
          style={{
            left: `${x}%`,
            top: `${y}%`,
            width: size,
            height: size,
            // Their middle lies on the spot, whatever their size.
            margin: `${-size / 2}px 0 0 ${-size / 2}px`,
            rotate: `${turn}deg`,
            animationDelay: `${i * 35}ms`,
          }}
        >
          {DRAWINGS[of].map((d) => (
            <path key={d} d={d} />
          ))}
        </svg>
      ))}
    </div>
  )
}
