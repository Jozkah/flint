import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) =>
      vars ? `${k} ${JSON.stringify(vars)}` : k,
  }),
}))

vi.mock('@/components/DiffView', () => ({
  DiffView: ({ diff }: { diff: string }) => <pre data-testid="diff">{diff}</pre>,
}))

vi.mock('@/lib/coworkGit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/coworkGit')>()
  return {
    ...actual,
    loadGitFileDiff: vi.fn().mockResolvedValue({
      diff: '@@ -0,0 +1 @@\n+added by git',
      binary: false,
      truncated: false,
    }),
  }
})

import { CoworkDiffPanel } from '../CoworkDiffPanel'
import type { CoworkFileDiff } from '@/lib/coworkDiffs'
import type { CoworkGitState } from '@/hooks/useCoworkGitStatus'
import { loadGitFileDiff, type GitStatus } from '@/lib/coworkGit'

const sandboxFiles: CoworkFileDiff[] = [
  {
    path: 'report.md',
    additions: 5,
    deletions: 2,
    operations: [{ diff: '+ new line', source: 'main' }],
  },
  {
    path: 'chart.py',
    additions: 1,
    deletions: 0,
    operations: [
      { diff: '+ import numpy', source: 'subagent', sourceName: 'researcher' },
    ],
  },
]

const noGit: CoworkGitState = {
  scope: 'working',
  setScope: vi.fn(),
  status: null,
  loading: false,
  error: undefined,
  nonce: 0,
  refresh: vi.fn(),
}

const plainPlan = (path: string) => ({
  source: path,
  folder: '/home/user/proj',
  destination: path,
  remapped: false,
})

function gitWith(status: GitStatus, over: Partial<CoworkGitState> = {}): CoworkGitState {
  return { ...noGit, status, ...over }
}

describe('CoworkDiffPanel', () => {
  it('summarises the totals across sandbox files when no folder is attached', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByTestId('changes-total')).toHaveTextContent('+6−2')
  })

  it('shows a lone sandbox source without section headers', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(
      screen.queryByText('common:changes.sandboxOutput')
    ).toBeNull()
    expect(
      screen.queryByText('common:changes.projectWorkingTree')
    ).toBeNull()
  })

  it('reveals a sandbox file’s hunks only once it is expanded', async () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByTestId('diff')).toBeNull()
    await userEvent.click(screen.getByText('report.md'))
    expect(screen.getByTestId('diff')).toHaveTextContent('+ new line')
  })

  it('attributes a subagent’s edit to it', async () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
      />
    )
    await userEvent.click(screen.getByText('chart.py'))
    expect(screen.getByText('researcher')).toBeInTheDocument()
  })

  it('labels both sources when the repo and the sandbox each have changes', () => {
    const status: GitStatus = {
      branch: 'main',
      repoRoot: '/home/user/proj',
      additions: 3,
      deletions: 1,
      files: [
        {
          path: 'src/a.ts',
          origPath: null,
          status: 'modified',
          staged: false,
          unstaged: true,
          additions: 3,
          deletions: 1,
          binary: false,
        },
      ],
    }
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder="/home/user/proj"
        git={gitWith(status)}
        onClose={vi.fn()}
      />
    )
    expect(
      screen.getByText('common:changes.projectWorkingTree')
    ).toBeInTheDocument()
    expect(screen.getByText('common:changes.sandboxOutput')).toBeInTheDocument()
    // Combined totals: git 3/1 + sandbox 6/2.
    expect(screen.getByTestId('changes-total')).toHaveTextContent('+9−3')
    expect(screen.getByText('src/a.ts')).toBeInTheDocument()
  })

  it('lists a file once: the session list keeps it, the working tree drops it', () => {
    const shared = sandboxFiles[0]
    const status: GitStatus = {
      branch: 'main',
      repoRoot: '/home/user/proj',
      additions: shared.additions,
      deletions: shared.deletions,
      files: [
        {
          path: shared.path,
          origPath: null,
          status: 'modified',
          staged: false,
          unstaged: true,
          additions: shared.additions,
          deletions: shared.deletions,
          binary: false,
        },
      ],
    }
    render(
      <CoworkDiffPanel
        sandboxFiles={[shared]}
        folder="/home/user/proj"
        git={gitWith(status)}
        onClose={vi.fn()}
      />
    )
    // Nothing else in the working tree: its section goes altogether.
    expect(screen.queryByText('common:changes.projectWorkingTree')).toBeNull()
    expect(screen.getAllByText(shared.path)).toHaveLength(1)
    // Counted once.
    expect(screen.getByTestId('changes-total')).toHaveTextContent(
      `+${shared.additions}−${shared.deletions}`
    )
  })

  it('loads a project file diff lazily on expand', async () => {
    const status: GitStatus = {
      branch: 'main',
      repoRoot: '/home/user/proj',
      additions: 3,
      deletions: 1,
      files: [
        {
          path: 'src/a.ts',
          origPath: null,
          status: 'modified',
          staged: false,
          unstaged: true,
          additions: 3,
          deletions: 1,
          binary: false,
        },
      ],
    }
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder="/home/user/proj"
        git={gitWith(status)}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByTestId('diff')).toBeNull()
    await userEvent.click(screen.getByText('src/a.ts'))
    expect(await screen.findByTestId('diff')).toHaveTextContent('added by git')
  })

  it('re-reads a stale list instead of showing counts over an empty diff', async () => {
    // The status was read while the edits were uncommitted; the agent then
    // committed them, so the row's diff is now empty.
    vi.mocked(loadGitFileDiff).mockResolvedValueOnce({
      diff: '',
      binary: false,
      truncated: false,
    })
    const refresh = vi.fn()
    const status: GitStatus = {
      branch: 'fix/stock-change',
      repoRoot: '/home/user/KewScraper',
      additions: 9,
      deletions: 7,
      files: [
        {
          path: 'integrations/ingestion.go',
          origPath: null,
          status: 'modified',
          staged: false,
          unstaged: true,
          additions: 9,
          deletions: 7,
          binary: false,
        },
      ],
    }
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder="/home/user/KewScraper"
        git={gitWith(status, { refresh })}
        onClose={vi.fn()}
      />
    )
    await userEvent.click(screen.getByText('integrations/ingestion.go'))
    expect(
      await screen.findByText('common:changes.staleRow')
    ).toBeInTheDocument()
    expect(screen.queryByText('common:changes.noDiff')).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('reports a clean working tree for an attached repo with no changes', () => {
    const status: GitStatus = {
      branch: 'main',
      repoRoot: '/home/user/proj',
      additions: 0,
      deletions: 0,
      files: [],
    }
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder="/home/user/proj"
        git={gitWith(status)}
        onClose={vi.fn()}
      />
    )
    expect(
      screen.getByText('common:changes.cleanWorkingTree')
    ).toBeInTheDocument()
  })

  it('says the folder is not a repo when status is null', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder="/home/user/plain"
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('common:changes.noRepo')).toBeInTheDocument()
  })

  it('says what will appear here when nothing has changed anywhere', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('common:changes.empty')).toBeInTheDocument()
  })
})

/**
 * Git says these files differ. It does not say who made them differ.
 *
 * Without the ledger every row here reads as the agent's work, which is how a
 * user's own uncommitted changes get handed back to them as Jan's.
 */
describe('what the Changes panel claims about each file', () => {
  const status: GitStatus = {
    branch: 'main',
    repoRoot: '/repo',
    files: [
      {
        path: 'mine.ts',
        origPath: null,
        status: 'modified',
        staged: false,
        unstaged: true,
        additions: 1,
        deletions: 0,
        binary: false,
      },
      {
        path: 'theirs.ts',
        origPath: null,
        status: 'modified',
        staged: false,
        unstaged: true,
        additions: 1,
        deletions: 0,
        binary: false,
      },
      {
        path: 'built.js',
        origPath: null,
        status: 'untracked',
        staged: false,
        unstaged: true,
        additions: 0,
        deletions: 0,
        binary: false,
      },
    ],
    additions: 2,
    deletions: 0,
  }

  const show = (origins?: Parameters<typeof CoworkDiffPanel>[0]['origins']) =>
    render(
      <CoworkDiffPanel
        sandboxFiles={[]}
        folder="/repo"
        git={gitWith(status)}
        origins={origins}
        onClose={vi.fn()}
      />
    )

  it('labels each row with what is actually known about it', () => {
    show([
      {
        path: 'mine.ts',
        destination: 'repository',
        evidence: 'jan-write',
        alsoPreExisting: false,
      },
      {
        path: 'theirs.ts',
        destination: 'repository',
        evidence: 'pre-existing',
        alsoPreExisting: false,
      },
      {
        path: 'built.js',
        destination: 'repository',
        evidence: 'observed-in-run',
        alsoPreExisting: false,
      },
    ])

    expect(
      screen.getByText('common:coworkOrigins.row.jan-write')
    ).toBeInTheDocument()
    expect(
      screen.getByText('common:coworkOrigins.row.pre-existing')
    ).toBeInTheDocument()
    expect(
      screen.getByText('common:coworkOrigins.row.observed-in-run')
    ).toBeInTheDocument()
  })

  it('says so when Jan wrote over changes that were already there', () => {
    show([
      {
        path: 'mine.ts',
        destination: 'repository',
        evidence: 'jan-write',
        alsoPreExisting: true,
      },
    ])

    expect(
      screen.getByText('common:coworkOrigins.row.jan-write-over')
    ).toBeInTheDocument()
    expect(
      screen.queryByText('common:coworkOrigins.row.jan-write')
    ).toBeNull()
  })

  // Before any run there is no ledger. Labelling nothing is right; labelling
  // everything as Jan's would not be.
  it('claims nothing about a session that has not run', () => {
    show()

    expect(screen.getByText('mine.ts')).toBeInTheDocument()
    expect(
      screen.queryByText('common:coworkOrigins.row.jan-write')
    ).toBeNull()
    expect(
      screen.queryByText('common:coworkOrigins.row.observed-in-run')
    ).toBeNull()
  })

  it('applies a sandbox file to the folder, asking before it replaces one', async () => {
    const user = userEvent.setup()
    const onApplyFile = vi
      .fn()
      .mockResolvedValueOnce('exists')
      .mockResolvedValueOnce('replaced')
    render(
      <CoworkDiffPanel
        sandboxFiles={[sandboxFiles[0]]}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
        onApplyFile={onApplyFile}
        applyPlanFor={plainPlan}
      />
    )
    await user.click(screen.getByRole('button', { name: /common:changes.applyHint/ }))
    expect(onApplyFile).toHaveBeenLastCalledWith('report.md', false, expect.anything())
    expect(await screen.findByRole('alert')).toHaveTextContent('common:changes.applyExists')
    await user.click(screen.getByRole('button', { name: 'common:changes.applyReplace' }))
    expect(onApplyFile).toHaveBeenLastCalledWith('report.md', true, expect.anything())
    expect(await screen.findByText('common:changes.applyReplaced')).toBeInTheDocument()
  })

  it('reports a failed copy and offers no apply without a folder', async () => {
    const user = userEvent.setup()
    const onApplyFile = vi.fn().mockRejectedValue({ message: 'denied' })
    const { rerender } = render(
      <CoworkDiffPanel
        sandboxFiles={[sandboxFiles[0]]}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
        onApplyFile={onApplyFile}
        applyPlanFor={plainPlan}
      />
    )
    await user.click(screen.getByRole('button', { name: /common:changes.applyHint/ }))
    expect(await screen.findByText(/common:changes.applyFailed.*denied/)).toBeInTheDocument()
    rerender(
      <CoworkDiffPanel sandboxFiles={[sandboxFiles[0]]} folder={null} git={noGit} onClose={vi.fn()} />
    )
    expect(
      screen.queryByRole('button', { name: /common:changes.applyHint/ })
    ).not.toBeInTheDocument()
  })

  it('offers no Apply for a file it could only fail to copy', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={[sandboxFiles[0]]}
        folder="/home/user/proj"
        git={noGit}
        onClose={vi.fn()}
        onApplyFile={vi.fn()}
        applyPlanFor={() => null}
      />
    )
    expect(
      screen.queryByRole('button', { name: /common:changes.applyHint/ })
    ).toBeNull()
  })

  it('shows a guessed destination and copies only once it is accepted', async () => {
    const user = userEvent.setup()
    const onApplyFile = vi.fn().mockResolvedValue('created')
    render(
      <CoworkDiffPanel
        sandboxFiles={[{ ...sandboxFiles[0], path: 'KewScraper/go.mod' }]}
        folder="C:\\Coding\\KewScraper"
        git={noGit}
        onClose={vi.fn()}
        onApplyFile={onApplyFile}
        applyPlanFor={(path) => ({
          source: path,
          folder: 'C:\\Coding\\KewScraper',
          destination: 'go.mod',
          remapped: true,
        })}
      />
    )
    await user.click(screen.getByRole('button', { name: /common:changes.applyHint/ }))
    expect(onApplyFile).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('"path":"go.mod"')
    await user.click(screen.getByRole('button', { name: 'common:changes.applyConfirm' }))
    expect(onApplyFile).toHaveBeenCalledWith('KewScraper/go.mod', false, expect.anything())
  })

  it('lists files edited in place apart from sandbox output', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={[
          { ...sandboxFiles[0], path: 'C:\\Coding\\KewScraper\\main.go' },
          { ...sandboxFiles[0], path: 'C:\\Coding\\KewScraper\\utils\\utils.go' },
          sandboxFiles[1],
        ]}
        folder={null}
        git={noGit}
        onClose={vi.fn()}
        isSandboxPath={(path) => !path.startsWith('C:')}
      />
    )
    expect(
      screen.getByText(/common:changes\.changedIn .*KewScraper/)
    ).toBeInTheDocument()
    expect(screen.getByText('common:changes.sandboxOutput')).toBeInTheDocument()
    // Shown relative to the folder they were changed in.
    expect(screen.getByText('utils/utils.go')).toBeInTheDocument()
    expect(screen.getByText('main.go')).toBeInTheDocument()
  })

  it('offers the comparison scope only for a Git repository', () => {
    render(
      <CoworkDiffPanel
        sandboxFiles={sandboxFiles}
        folder="/home/user/proj"
        git={noGit}
        onClose={vi.fn()}
      />
    )
    expect(screen.queryByTitle('common:changes.scopeLabel')).toBeNull()
  })
})
