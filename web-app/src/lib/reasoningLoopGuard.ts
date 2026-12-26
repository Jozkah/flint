/** Longest repeating unit looked for, in whitespace-separated tokens. */
const MAX_PERIOD = 64
/** The history kept: room for the longest unit repeated four times. */
const WINDOW = MAX_PERIOD * 4
/** A repeat shorter than this many tokens in total is never called a loop. */
const MIN_COVERED = 48
/** A unit must come round at least this often. */
const MIN_REPEATS = 4
/**
 * The most unfinished text held while waiting for a word to end. A longer run
 * with no whitespace (minified blob, base64) is closed off as one token, so
 * memory and the per-delta join cost stay bounded.
 */
const MAX_PENDING = 1024

/** How many words make a phrase. */
const PHRASE = 5
/** A phrase that was said this often is worn out. */
const WORN = 10
/** Of so many words on end, so many have to be worn phrases to call it a circle. */
const THOUGHTS = { stretch: 1000, worn: 700 }
/** An answer may have to say the same a thousand times: somebody asked for it. */
const ANSWER = { stretch: 20_000, worn: 19_000 }
/** The phrases remembered; then it begins anew. */
const MAX_PHRASES = 100_000
/** Scripts written without spaces: each character counts as a word. */
const UNSPACED = '\\u0e00-\\u0eff\\u1000-\\u109f\\u1780-\\u17ff\\u3040-\\u30ff\\u3400-\\u9fff'
const WORDS = new RegExp(`[${UNSPACED}]|[^${UNSPACED}]+`, 'g')

/**
 * Tells thoughts that go round in circles from long ones. Such a model does not
 * always repeat itself exactly: it says the same thirty sentences in ever
 * another order, for hours. But then nearly all it says it has said many times.
 * Of 87 long thoughts of one model the two that never ended came to 100 % of
 * worn phrases within 8,000 words, one that just found its way out to 53 %, and
 * all others to 12 % at most.
 */
class Circle {
  private last: number[] = []
  private readonly said = new Map<number, number>()
  private readonly worn: Uint8Array
  private at = 0
  private wornWords = 0

  constructor(private readonly limit: typeof THOUGHTS) {
    this.worn = new Uint8Array(limit.stretch)
  }

  /** Whether the thoughts go round in a circle, with this said. */
  add(text: string): boolean {
    return (text.match(WORDS) ?? []).some((word) => this.addWord(word))
  }

  private addWord(word: string): boolean {
    let hash = 0
    for (let i = 0; i < word.length; i++) hash = (Math.imul(hash, 31) + word.charCodeAt(i)) | 0
    this.last = [...this.last.slice(1 - PHRASE), hash]
    if (this.last.length < PHRASE) return false
    const phrase = this.last.reduce((all, one) => (Math.imul(all, 0x01000193) ^ one) | 0, 0)
    const times = this.said.get(phrase) ?? 0
    if (times === 0 && this.said.size >= MAX_PHRASES) this.said.clear()
    this.said.set(phrase, times + 1)
    const isWorn = times >= WORN ? 1 : 0
    this.wornWords += isWorn - this.worn[this.at]
    this.worn[this.at] = isWorn
    this.at = (this.at + 1) % this.limit.stretch
    return this.wornWords >= this.limit.worn
  }
}

/** Cuts a stream into words, whatever pieces it comes in. */
class Words {
  private pending = ''

  take(delta: string): string[] {
    const words = (this.pending + delta).split(/\s+/)
    this.pending = words.pop() ?? ''
    if (this.pending.length > MAX_PENDING) {
      words.push(this.pending.slice(0, MAX_PENDING))
      this.pending = ''
    }
    return words.filter(Boolean)
  }
}

/** Sees that an answer only repeats itself, and will not come to an end. */
export class ReplyLoopGuard {
  private readonly words = new Words()
  private readonly circle = new Circle(ANSWER)

  add(delta: string): boolean {
    return this.words.take(delta).filter((word) => this.circle.add(word)).length > 0
  }
}

/**
 * Detect a model stuck repeating the same reasoning, independent of stream
 * chunks. The repeating unit can be any length: a whole paragraph, or three
 * numbers over and over (`5228, 12804, 17892,` repeated through a process
 * list), which a fixed-size block check never saw. What it says over and over
 * without a fixed order is told by its phrases (`Circle`).
 */
export class ReasoningLoopGuard {
  private readonly words = new Words()
  private tokens: string[] = []
  private readonly circle = new Circle(THOUGHTS)

  add(delta: string): boolean {
    const said = this.words.take(delta)
    this.tokens.push(...said)
    if (this.tokens.length > WINDOW) this.tokens.splice(0, this.tokens.length - WINDOW)
    return said.filter((word) => this.circle.add(word)).length > 0 || this.looping()
  }

  private looping(): boolean {
    const t = this.tokens
    const count = t.length
    for (let period = 1; period <= MAX_PERIOD; period++) {
      // Enough repeats to cover MIN_COVERED tokens (a short unit needs more
      // rounds than a long one), and never fewer than MIN_REPEATS.
      const repeats = Math.max(MIN_REPEATS, Math.ceil(MIN_COVERED / period))
      const span = period * repeats
      if (span > count) continue
      let same = true
      for (let i = count - span + period; i < count; i++) {
        if (t[i] !== t[i - period]) {
          same = false
          break
        }
      }
      if (same) return true
    }
    return false
  }
}
