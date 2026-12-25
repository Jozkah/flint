import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { createFakeApi, makeRoom, renderWithApi } from './roomsTestUtils'
import { RoomComposer } from '../RoomComposer'

vi.mock('@/i18n/react-i18next-compat', async () => {
  const u = await import('./roomsT')
  return { useTranslation: () => ({ t: u.t }), i18n: { t: u.t } }
})
vi.mock('@/lib/platform/utils', async (orig) => ({
  ...(await orig<typeof import('@/lib/platform/utils')>()),
  isPlatformTauri: () => true,
}))
const readDroppedPaths = vi.fn()
vi.mock('@/lib/droppedPaths', async (orig) => ({
  ...(await orig<typeof import('@/lib/droppedPaths')>()),
  readDroppedPaths: (...a: unknown[]) => readDroppedPaths(...a),
}))

const drop = async (data: Record<string, string>) => {
  const { api } = createFakeApi()
  const { container } = renderWithApi(<RoomComposer room={makeRoom()} />, api)
  const form = container.querySelector('[data-drop-zone="true"]') as HTMLElement
  await act(async () => {
    fireEvent.drop(form, {
      dataTransfer: {
        types: Object.keys(data),
        getData: (t: string) => data[t] ?? '',
        files: [],
        items: [],
      },
    })
  })
}

describe('RoomComposer pastes', () => {
  const paste = async (text: string, ...files: File[]) => {
    const { api } = createFakeApi()
    const { container } = renderWithApi(<RoomComposer room={makeRoom()} />, api)
    const box = container.querySelector('textarea') as HTMLTextAreaElement
    let native = true
    await act(async () => {
      native = fireEvent.paste(box, {
        clipboardData: {
          types: ['text/plain', 'Files'],
          getData: (t: string) => (t === 'text/plain' ? text : ''),
          files,
          items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
        },
      })
    })
    return { box, native, container }
  }

  it('adds a copied file as its contents, like a dropped one', async () => {
    const notes = new File(['buy rope'], 'notes.md', { type: 'text/markdown' })
    const { box, native } = await paste('', notes)
    expect(native).toBe(false)
    await waitFor(() => expect(box.value).toContain('buy rope'))
    expect(box.value).toContain('notes.md')
  })

  it('says so when a copied file cannot be added', async () => {
    const { container } = await paste('', new File(['x'], 'photo.png', { type: 'image/png' }))
    await waitFor(() => expect(container.textContent).toContain('photo.png'))
  })

  it('leaves cells that come with a picture of them to the text box', async () => {
    const { native, container } = await paste('Oslo\t12', new File(['x'], 'image.png', { type: 'image/png' }))
    expect(native).toBe(true)
    expect(container.textContent).not.toContain('image.png')
  })
})

describe('RoomComposer drops that name paths as text', () => {
  beforeEach(() => {
    readDroppedPaths.mockReset()
    readDroppedPaths.mockResolvedValue({ files: [], folders: [], failed: [] })
  })

  it('does not read a path a web page put in text/plain or text/uri-list', async () => {
    await drop({ 'text/plain': '/home/me/.ssh/id_rsa' })
    await drop({ 'text/uri-list': 'file:///home/me/.bashrc' })
    expect(readDroppedPaths).not.toHaveBeenCalled()
  })

  it('reads what the GNOME drag type names', async () => {
    await drop({ 'x-special/gnome-copied-files': 'copy\nfile:///home/me/a.txt' })
    await waitFor(() => expect(readDroppedPaths).toHaveBeenCalled())
  })
})
