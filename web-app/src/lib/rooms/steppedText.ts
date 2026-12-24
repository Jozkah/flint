/**
 * A reply written in several steps, each step's text a paragraph of its own.
 *
 * Joined as they came, "Let me read the file." and "@Bob it is line 8" were one
 * sentence, and `cleanReply` looks for a copied header or a repeated paragraph
 * only where one begins.
 */
export class SteppedText {
  text = ''
  private apart = false

  constructor(private readonly onText: (delta: string) => void) {}

  /** What comes next was written after a tool ran. */
  nextStep(): void {
    this.apart = !!this.text
  }

  add(delta: string): void {
    let next = delta
    if (this.apart) {
      next = next.trimStart()
      if (!next) return
      this.apart = false
      const ends = /\n{0,2}$/.exec(this.text)![0].length
      next = '\n\n'.slice(ends) + next
    }
    if (!next) return
    this.text += next
    this.onText(next)
  }
}
