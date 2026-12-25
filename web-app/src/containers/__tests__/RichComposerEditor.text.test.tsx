/**
 * What is typed or pasted is what is sent. The editor behind the box thinks in
 * documents: a pasted program went out with a blank line after each line,
 * `__init__` in bold and `main.py` as a link to http://main.py.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import { RichComposerEditor, type RichComposerHandle } from '../RichComposerEditor'

const onSend = vi.fn()
let draft = ''

function Box({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial)
  draft = value
  return (
    <RichComposerEditor
      value={value}
      onChange={setValue}
      onSend={onSend}
      onPaste={vi.fn()}
      placeholder="Message"
    />
  )
}

async function box(initial = '') {
  const { unmount } = render(<Box initial={initial} />)
  const input = await screen.findByRole('textbox', { name: 'common:composer.messageLabel' })
  const { editor } = input as unknown as { editor: Editor }
  await act(async () => void editor.commands.focus('end'))
  return {
    input,
    editor,
    unmount,
    paste: (text: string) => act(async () => void editor.view.pasteText(text, new Event('paste') as ClipboardEvent)),
    /** Key by key, as the shortcuts of the editor see it. */
    type: async (text: string) => {
      for (const key of text) {
        await act(async () => {
          if (key === '\n') return void fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
          const { view } = editor
          const { from, to } = view.state.selection
          const taken = view.someProp('handleTextInput', (handle) =>
            handle(view, from, to, key, () => view.state.tr.insertText(key, from, to))
          )
          if (!taken) view.dispatch(view.state.tr.insertText(key, from, to))
        })
      }
    },
    sent: () => {
      onSend.mockClear()
      fireEvent.keyDown(input, { key: 'Enter' })
      return onSend.mock.calls[0]?.[0] as string
    },
  }
}

const PROGRAM = [
  'class Total:',
  '    def __init__(self, items):',
  '        self.name = __name__',
  '        self.sum = 2 *len(items)* 3',
  '',
  '    def _add_(self):',
  '\treturn "a_b_c" & <x>  # see main.py',
  '',
  '',
  'print(Total([1]).sum)',
].join('\n')

const TEXTS = [
  PROGRAM,
  '| a | b |\n|---|---|\n| 1 | 2 |',
  'name: x\nlist:\n  - one\n  - two\n\nother: 1',
  'one\ntwo',
  'one\n\ntwo',
  'one\n\n\n\ntwo',
  'run main.py, then README.md, build.rs and deploy.sh',
  'see https://example.com/a_b_?q=1&x=*y*#z and mail a.b@example.com ok',
  '1. first\n2. second',
  '- a\n- b\n\nEnd',
  'Items:\n- a\n- b\nEnd',
  '# not a heading\ntext',
  '> quoted\nnot quoted',
  '---\ntitle: x\n---',
  '*one* **two** _three_ __four__ ~~five~~ `six`',
  '<b>bold</b> &amp; <script>alert(1)</script>',
  'C:\\Users\\Ada\\new\\table\\\\share \\_ \\*',
  '```js\nconst x = 1\n\nconst y = 2\n```\nand then',
  '    four spaces\n  two',
  '$$x^2$$ and \\[ a+b \\] and $5',
  '[link](javascript:alert(1)) ![x](y.png)',
  'مرحبا\nبالعالم',
  '&nbsp; stays',
]

describe('the text of a message', () => {
  it.each(TEXTS)('is what was pasted: %j', async (text) => {
    const { paste, sent } = await box()
    await paste(text)
    expect(draft).toBe(text)
    expect(sent()).toBe(text)
  })

  it.each(TEXTS)('is what the draft said: %j', async (text) => {
    const { editor, type, sent } = await box(text)
    expect(sent()).toBe(text)
    // And still is when it is gone on with: below a list on a line of its own.
    await act(async () => void editor.commands.focus('end'))
    await type('!')
    expect(draft).toBe(text.endsWith('2. second') ? `${text}\n!` : `${text}!`)
  })

  it.each([
    'run main.py, then README.md and build.rs now',
    'open __init__.py and _config_ in x_y_z',
    'mail a.b@example.com or see example.com ok',
    'one\ntwo\n\nthree',
    '2 *a* 3 **b** `c` ~~d~~ e',
    '--- a/file',
    '```js\nconst x = 1\nconst y = 2\n```\nand then?',
    '- a\n- b',
    '* a\n+ b',
    '> a\nb',
  ])('is what was typed: %j', async (text) => {
    const { type, sent } = await box()
    await type(text)
    expect(sent()).toBe(text)
  })

  it('goes on in a code block where Enter adds a line', async () => {
    render(
      <RichComposerEditor value="" onChange={(text) => (draft = text)} onSend={onSend} onPaste={vi.fn()} placeholder="" enterInsertsNewline />
    )
    const input = await screen.findByRole('textbox', { name: 'common:composer.messageLabel' })
    const { editor } = input as unknown as { editor: Editor }
    await act(async () => {
      editor.commands.focus('end')
      editor.commands.insertContent('```js')
      fireEvent.keyDown(input, { key: 'Enter' })
      editor.commands.insertContent('x = 1')
    })
    expect(draft).toBe('```js\nx = 1\n```')
  })

  it('is formatted while it is typed', async () => {
    const { input, type, sent } = await box()
    await type('**bold** and `code` and - no list')
    expect(input.querySelector('strong')?.textContent).toBe('bold')
    expect(input.querySelector('code')?.textContent).toBe('code')
    expect(sent()).toBe('**bold** and `code` and - no list')
  })

  describe('pasted from another program', () => {
    /** Both flavours on the clipboard, as browsers and offices put them. */
    const copied = (html: string, text: string, vscode = '') => {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      const data: Record<string, string> = { 'text/html': html, 'text/plain': text, 'vscode-editor-data': vscode }
      const getData = (type: string) => data[type] ?? ''
      return Object.assign(event, { clipboardData: { getData, types: ['text/html', 'text/plain'], files: [], items: [] } })
    }

    it('keeps what a web page had in it, its paragraphs apart', async () => {
      const { input, sent } = await box('Look: ')
      const html =
        '<p>See <a href="https://example.org/x">this <b>page</b></a>.</p><hr><p>And <a href="https://a.b/c_d_">https://a.b/c_d_</a></p><ul><li>one</li><li>two</li></ul>'
      await act(async () => void fireEvent(input, copied(html, 'x')))
      expect(sent()).toBe(
        'Look: See [this **page**](https://example.org/x).\n\nAnd https://a.b/c_d_\n\n- one\n- two'
      )
    })

    it.each([
      ['cells of a table', '<table><tr><td><b>a</b></td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>', 'a\tb\n1\t2'],
      ['lines of code', '<div style="white-space:pre"><div>if x:</div><div>    y = __z__</div><br><div>pass</div></div>', 'if x:\n    y = __z__\n\npass'],
      ['plain paragraphs', '<p>one</p>\n<p>two</p>', 'one\n\ntwo'],
    ])('takes the plain text of %s', async (_what, html, text) => {
      const { input, sent } = await box()
      await act(async () => void fireEvent(input, copied(html, text)))
      expect(sent()).toBe(text)
    })

    it('makes a block of lines from VS Code and goes on below it, where Enter sends', async () => {
      const { input, editor, type, sent } = await box('Fix this:')
      const lines = 'const a = 1\r\nconst __b__ = 2'
      const html = '<div><div><b>const</b> a = 1</div><div>const __b__ = 2</div></div>'
      const from = JSON.stringify({ mode: 'typescript' })
      await act(async () => void fireEvent(input, copied(html, lines, from)))
      expect(editor.isActive('codeBlock')).toBe(false)
      await type('Thanks')
      expect(sent()).toBe('Fix this:\n```typescript\nconst a = 1\nconst __b__ = 2\n```\nThanks')
      // One word of it is a word.
      await act(async () => void fireEvent(input, copied('<div><b>main.py</b></div>', 'main.py', from)))
      expect(sent()).toMatch(/\nThanksmain\.py$/)
      // And in code everything is text.
      await act(async () => void editor.commands.setTextSelection(14))
      await act(async () => void fireEvent(input, copied('<b>x</b>', 'x\ny', from)))
      expect(draft).toContain('```typescript\ncox\nynst a = 1\n')
    })

    it('makes a link of an address pasted over a word, and none of one by itself', async () => {
      const { editor, paste, sent } = await box('see this')
      await act(async () => void editor.commands.setTextSelection({ from: 5, to: 9 }))
      await paste('https://example.org/x')
      expect(sent()).toBe('see [this](https://example.org/x)')
    })
  })

  it('is copied out of the box as it is sent', async () => {
    const text = '**bold** and `code`\n\n```js\nconst x = 1\nx++\n```\n- a\n- b'
    const { editor } = await box(text)
    const { view } = editor
    const { doc } = view.state
    expect(view.serializeForClipboard(doc.slice(0, doc.content.size)).text).toBe(text)
    let code = 0
    doc.descendants((node, at) => void (node.type.name === 'codeBlock' && (code = at)))
    expect(view.serializeForClipboard(doc.slice(code + 7, code + 14)).text).toBe('x = 1\nx')
  })

  it('goes on where the caret stands with the lines put in by the app', async () => {
    const handle = createRef<RichComposerHandle>()
    render(
      <RichComposerEditor ref={handle} value="Before: " onChange={vi.fn()} onSend={onSend} onPaste={vi.fn()} placeholder="" />
    )
    const input = await screen.findByRole('textbox', { name: 'common:composer.messageLabel' })
    await act(async () => {
      ;(input as unknown as { editor: Editor }).editor.commands.focus('end')
      handle.current!.insertText('one\n\n  __two__')
    })
    onSend.mockClear()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend.mock.calls[0][0]).toBe('Before: one\n\n  __two__')
  })
})
