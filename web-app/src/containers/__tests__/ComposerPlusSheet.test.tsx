import { createRef } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

import { ComposerPlusSheet, PlusSheetRow } from '../ComposerPlusSheet'

const handlers = () => ({
  onPickImages: vi.fn(),
  onPickAudio: vi.fn(),
  onPickVideo: vi.fn(),
  onPickDocuments: vi.fn(),
  ingestingDocs: false,
})

describe('ComposerPlusSheet', () => {
  it('holds what can be attached and every setting behind one button', () => {
    const attach = handlers()
    const onWeb = vi.fn()
    render(
      <ComposerPlusSheet
        attach={attach}
        attachDisabled={false}
        fileInputRef={createRef()}
        accept="*"
        onFileChange={() => {}}
        webSearch={{ enabled: false, onChange: onWeb }}
        rows={<PlusSheetRow label="Permissions"><button>Ask</button></PlusSheetRow>}
        controls={<button aria-label="Sampling" />}
      />
    )
    expect(screen.getAllByRole('button')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('composer-plus'))
    expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sampling' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch'))
    expect(onWeb).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByTestId('composer-attach-documents'))
    expect(attach.onPickDocuments).toHaveBeenCalledTimes(1)
  })

  // The picker answers after the sheet has closed; an input inside it would be
  // gone by then, and the picked file with it.
  it('takes a picked file once the sheet is closed', () => {
    const input = createRef<HTMLInputElement>()
    const onFileChange = vi.fn()
    render(
      <ComposerPlusSheet attach={handlers()} attachDisabled={false} fileInputRef={input} accept="*" onFileChange={onFileChange} />
    )
    expect(input.current).not.toBeNull()
    fireEvent.change(input.current!, { target: { files: [new File(['a'], 'a.txt')] } })
    expect(onFileChange).toHaveBeenCalledTimes(1)
  })

  it('offers no attachments where none can be sent', () => {
    render(<ComposerPlusSheet attachDisabled={false} fileInputRef={createRef()} accept="*" onFileChange={() => {}} />)
    fireEvent.click(screen.getByTestId('composer-plus'))
    expect(screen.queryByTestId('composer-attach-files')).toBeNull()
  })
})
