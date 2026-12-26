import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ClipboardEvent, DragEvent } from 'react'
import { useComposerDropPaste } from '../useComposerDropPaste'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

type Options = Parameters<typeof useComposerDropPaste>[0]

function composer(over: Partial<Options> = {}) {
  const taken = {
    attachFiles: vi.fn(),
    processImageFiles: vi.fn(async () => {}),
    processAudioFiles: vi.fn(async () => {}),
    processVideoFiles: vi.fn(async () => {}),
    attachDroppedDocuments: vi.fn(async () => {}),
    requestCapabilities: vi.fn(),
  }
  const options = {
    attachmentsEnabled: true,
    attachmentsKey: 'thread',
    attachments: [],
    audioSupported: true,
    videoSupported: true,
    richComposerRef: { current: null },
    latestPromptRef: { current: '' },
    setPrompt: vi.fn(),
    attachFileUris: vi.fn(async () => {}),
    setPathOffer: vi.fn(),
    offerPastedPath: vi.fn(async () => {}),
    ...taken,
    ...over,
  } as unknown as Options
  return { ...taken, ...renderHook(() => useComposerDropPaste(options)).result.current }
}

const file = (name: string, type: string) => new File(['x'], name, { type })
const pasted = (files: File[], text = '') => {
  const event = {
    preventDefault: vi.fn(),
    clipboardData: {
      types: [...(files.length ? ['Files'] : []), ...(text ? ['text/plain'] : [])],
      files,
      items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  }
  return event as typeof event & ClipboardEvent
}

describe('files copied in a file manager and pasted', () => {
  const pdf = file('lease.pdf', 'application/pdf')
  const csv = file('sales.csv', 'text/csv')
  const png = file('photo.png', 'image/png')
  const mp3 = file('talk.mp3', 'audio/mpeg')

  // They were looked at for pictures only, and dropped without a word.
  it('attaches documents as if they were dropped', async () => {
    const { handlePaste, attachDroppedDocuments, attachFiles } = composer()
    const event = pasted([pdf, csv])
    await handlePaste(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(attachDroppedDocuments).toHaveBeenCalledWith([pdf, csv])
    expect(attachFiles).not.toHaveBeenCalled()
  })

  it('takes each file of a mixed paste to its own place, once', async () => {
    const box = composer()
    await box.handlePaste(pasted([pdf, png, mp3]))
    expect(box.attachDroppedDocuments).toHaveBeenCalledWith([pdf])
    expect(box.attachFiles).toHaveBeenCalledWith([png])
    expect(box.attachFiles).toHaveBeenCalledTimes(1)
    expect(box.processAudioFiles).toHaveBeenCalledWith([mp3])
    expect(box.processAudioFiles).toHaveBeenCalledTimes(1)
  })

  it('does with them what a drop of them does', async () => {
    const box = composer({ audioSupported: false })
    const files = [pdf, mp3]
    const drop = { preventDefault: vi.fn(), stopPropagation: vi.fn(), dataTransfer: { files } }
    box.handleDrop(drop as unknown as DragEvent)
    await box.handlePaste(pasted(files))
    // The sound is asked about first, both times.
    expect(box.requestCapabilities).toHaveBeenCalledTimes(2)
    expect(box.requestCapabilities.mock.calls[1][0]).toEqual(box.requestCapabilities.mock.calls[0][0])
  })

  // The browser engine lists that picture as a file, like a copied one.
  it('takes the cells of a spreadsheet as text, not the picture drawn of them', async () => {
    const box = composer()
    const cells = pasted([file('image.png', 'image/png')], 'city\tunits\nOslo\t12')
    await box.handlePaste(cells)
    expect(cells.preventDefault).not.toHaveBeenCalled()
    expect(box.attachFiles).not.toHaveBeenCalled()
  })

  it('keeps a great many of them as a text file, like any long text', async () => {
    const box = composer()
    const rows = Array.from({ length: 3000 }, (_, i) => `Oslo ${i}\t${i}`).join('\n')
    await box.handlePaste(pasted([file('image.png', 'image/png')], rows))
    await vi.waitFor(() => expect(box.processImageFiles).toHaveBeenCalled())
    const [[[kept]]] = box.processImageFiles.mock.calls as unknown as [[[File]]]
    expect(kept.type).toBe('text/plain')
    expect(await kept.text()).toBe(rows)
    expect(box.attachFiles).not.toHaveBeenCalled()
  })

  it('attaches copied files whose names come along as text', async () => {
    const box = composer()
    await box.handlePaste(pasted([png], 'photo.png'))
    expect(box.attachFiles).toHaveBeenCalledWith([png])
    await box.handlePaste(pasted([png, pdf], 'photo.png\nlease.pdf'))
    expect(box.attachDroppedDocuments).toHaveBeenCalledWith([pdf])
  })

  it('leaves text and pictures to their own ways', async () => {
    const box = composer()
    const text = pasted([], 'hello')
    await box.handlePaste(text)
    expect(text.preventDefault).not.toHaveBeenCalled()
    await box.handlePaste(pasted([png]))
    expect(box.attachFiles).toHaveBeenCalledWith([png])
    expect(box.attachDroppedDocuments).not.toHaveBeenCalled()
  })
})
