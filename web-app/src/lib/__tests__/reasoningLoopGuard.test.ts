import { ReasoningLoopGuard, ReplyLoopGuard } from '../reasoningLoopGuard'

describe('ReplyLoopGuard', () => {
  const says = (guard: ReplyLoopGuard, text: string, times: number) =>
    Array.from({ length: times }).some(() => guard.add(text))

  it('ends an answer that will not end by itself', () => {
    expect(says(new ReplyLoopGuard(), 'and then the keeper lit the lamp again, ', 20_000)).toBe(true)
  })

  it('writes what was asked for a thousand times', () => {
    const guard = new ReplyLoopGuard()
    expect(says(guard, 'All work and no play makes Jack a dull boy.\n', 1_000)).toBe(false)
    // Nor does a long table with a few values in it come to an end.
    const rows = Array.from({ length: 4_000 }, (_, i) => `| ${i} | yes | no | ${(i * 7919) % 97} |\n`)
    expect(rows.some((row) => guard.add(row))).toBe(false)
  })
})

describe('ReasoningLoopGuard', () => {
  it('stops a long repeated reasoning sequence across stream chunks', () => {
    const guard = new ReasoningLoopGuard()
    const phrase = '17892, 5228, 12804, 5228, '
    let repeated = false
    for (const chunk of (phrase.repeat(30)).match(/.{1,13}/g) ?? []) {
      repeated = guard.add(chunk) || repeated
    }
    expect(repeated).toBe(true)
  })

  it('stops a short unit repeated through a list, whatever its length', () => {
    for (const unit of ['5228, ', '5228, 12804, 17892, ', '5228, 12804, 5228, 17892, 42176, ']) {
      const guard = new ReasoningLoopGuard()
      let repeated = false
      for (let i = 0; i < 60 && !repeated; i++) repeated = guard.add(unit)
      expect(repeated).toBe(true)
    }
  })

  it('stops a repeat that follows ordinary reasoning', () => {
    const guard = new ReasoningLoopGuard()
    expect(guard.add('The user wants the ChatGPT process killed, so I list the processes first. ')).toBe(false)
    let repeated = false
    for (let i = 0; i < 40 && !repeated; i++) repeated = guard.add('5228, 12804, 17892, ')
    expect(repeated).toBe(true)
  })

  it('allows a few repeats, tables and numbered lists', () => {
    const guard = new ReasoningLoopGuard()
    const rows = ['| name | pid |', '|---|---|', '| chrome | 1 |', '| chrome | 2 |', '| chrome | 3 |']
    const table = rows.join(String.fromCharCode(10))
    expect(guard.add(table)).toBe(false)
    expect(guard.add('yes yes yes yes yes ')).toBe(false)
  })

  it('keeps working after a long unbroken run, and still sees a later loop', () => {
    const guard = new ReasoningLoopGuard()
    for (let i = 0; i < 50; i++) {
      expect(guard.add(String(i).repeat(1500))).toBe(false)
    }
    expect(guard.add(' ' + 'alpha beta gamma '.repeat(20))).toBe(true)
  })

  // A model brooded for an hour and 43 minutes: 621,207 words, 298 different
  // ones, some thirty sentences in ever another order.
  it('stops thoughts that go round in circles without ever repeating exactly', () => {
    const sentences = Array.from(
      { length: 30 },
      (_, i) => `Wait, reading number ${i} says the line is the word uga and I will put out ${i}. `
    )
    let seed = 7
    const next = () => (seed = (seed * 16807) % 2147483647)
    const guard = new ReasoningLoopGuard()
    let words = 0
    let stopped = false
    while (!stopped && words < 20_000) {
      const said = sentences[next() % sentences.length]
      words += said.split(' ').length
      stopped = (said.match(/.{1,11}/g) ?? []).some((piece) => guard.add(piece))
    }
    expect(stopped).toBe(true)
    expect(words).toBeLessThan(9_000)

    // Written without spaces, too.
    const chinese = new ReasoningLoopGuard()
    const lines = Array.from({ length: 2_000 }, () => next() % 30)
    expect(lines.some((i) => chinese.add(`不对，第${i}行说的是这个词，所以我要输出第${i}个答案。\n`))).toBe(true)
  })

  it('lets a long thought come back to what it said, and check it line by line', () => {
    const guard = new ReasoningLoopGuard()
    const line = (i: number, round: number) =>
      `Row ${i} of the table has the value ${(i * 7919) % 997}, so the sum so far is ${i * round}. `
    for (let round = 1; round <= 9; round++) {
      for (let i = 0; i < 120; i++) expect(guard.add(line(i, 1))).toBe(false)
    }
    for (let i = 0; i < 3_000; i++) expect(guard.add(line(i, i % 13))).toBe(false)
  })

  it('allows reasoning with changing content', () => {
    const guard = new ReasoningLoopGuard()
    for (let i = 0; i < 100; i++) {
      expect(guard.add(`Step ${i}: inspect distinct evidence ${i * i}. `)).toBe(false)
    }
  })
})
