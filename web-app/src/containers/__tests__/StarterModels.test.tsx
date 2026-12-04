import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'

// Keys render as-is because no TranslationProvider is mounted.

const loadFiles = vi.fn(async () => [])
vi.mock('@/hooks/useRepoFiles', () => ({
  useRepoFiles: () => ({ filesByRepo: {}, loadFiles }),
}))
vi.mock('@/hooks/useFitContext', () => ({
  useFitContext: () => ({
    hardware: {
      cpu: { arch: 'x86_64', core_count: 8, extensions: [], name: 'CPU', usage: 0 },
      gpus: [],
      os_type: 'windows',
      os_name: 'win',
      total_memory: 64 * 1024,
    },
    devices: [],
  }),
}))
vi.mock('@/containers/HuggingFaceDownloadAction', () => ({
  HuggingFaceDownloadAction: (props: {
    repo: string
    group: { primary: { name: string } }
  }) => (
    <button data-testid="download" data-repo={props.repo}>
      {props.group.primary.name}
    </button>
  ),
}))

import { StarterModels } from '../StarterModels'
import { STARTER_MODELS } from '@/lib/starterModels'

describe('StarterModels', () => {
  it('lists every starter with its use, size, fit and a download of its listed file', () => {
    render(<StarterModels />)
    for (const entry of STARTER_MODELS) {
      const card = screen.getByTestId(`starter-model-${entry.id}`)
      expect(within(card).getByText(`hub:starter.models.${entry.id}`)).toBeInTheDocument()
      expect(within(card).getByText(`hub:starter.use.${entry.uses[0]}`)).toBeInTheDocument()
      expect(within(card).getByText('Q4_K_M')).toBeInTheDocument()
      expect(within(card).getByText('sweep:hub.fitsInMemory')).toBeInTheDocument()
      const download = within(card).getByTestId('download')
      expect(download).toHaveAttribute('data-repo', entry.repo)
      expect(download).toHaveTextContent(entry.file)
    }
  })

  it('fetches nothing unless asked to read the Hub', () => {
    loadFiles.mockClear()
    render(<StarterModels />)
    expect(loadFiles).not.toHaveBeenCalled()
  })

  it('marks one best start and reads each repo when live', () => {
    render(<StarterModels live />)
    expect(screen.getAllByText('hub:starter.bestHere')).toHaveLength(1)
    const last = STARTER_MODELS[STARTER_MODELS.length - 1]
    expect(
      within(screen.getByTestId(`starter-model-${last.id}`)).getByText('hub:starter.bestHere')
    ).toBeInTheDocument()
    for (const entry of STARTER_MODELS) {
      expect(loadFiles).toHaveBeenCalledWith(entry.repo)
    }
  })
})
