import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, vars?: Record<string, unknown>) =>
      vars ? `${k}:${JSON.stringify(vars)}` : k,
  }),
}))

// Replace the code editor with a textarea.
vi.mock('@uiw/react-textarea-code-editor', () => ({
  default: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string
    onChange: (e: { target: { value: string } }) => void
    placeholder?: string
  }) => (
    <textarea
      data-testid="code-editor"
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e as unknown as { target: { value: string } })}
    />
  ),
}))

// Heavy dnd-kit — replace with pass-throughs.
vi.mock('@dnd-kit/core', () => ({
  DndContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  closestCenter: vi.fn(),
  useSensor: vi.fn(),
  useSensors: vi.fn(() => []),
  PointerSensor: class {},
  KeyboardSensor: class {},
}))
vi.mock('@dnd-kit/sortable', () => ({
  SortableContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  verticalListSortingStrategy: {},
  arrayMove: <T,>(arr: T[], from: number, to: number) => {
    const a = [...arr]
    const [item] = a.splice(from, 1)
    a.splice(to, 0, item)
    return a
  },
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: null,
    isDragging: false,
  }),
}))
vi.mock('@dnd-kit/utilities', () => ({
  CSS: { Transform: { toString: () => '' } },
}))

import AddEditMCPServer from '../AddEditMCPServer'

const baseProps = () => ({
  open: true,
  onOpenChange: vi.fn(),
  editingKey: null as string | null,
  initialData: undefined as any,
  onSave: vi.fn(),
})

describe('AddEditMCPServer', () => {
  beforeEach(() => vi.clearAllMocks())

  it('renders add title by default', () => {
    render(<AddEditMCPServer {...baseProps()} />)
    expect(screen.getByText('mcp-servers:addServer')).toBeInTheDocument()
  })

  it('renders edit title and prefills fields when editing', () => {
    const props = baseProps()
    props.editingKey = 'srv1'
    props.initialData = {
      command: 'node',
      args: ['index.js'],
      env: { FOO: 'bar' },
      type: 'stdio',
    }
    render(<AddEditMCPServer {...props} />)
    expect(screen.getByText('mcp-servers:editServer')).toBeInTheDocument()
    expect(screen.getByDisplayValue('srv1')).toBeInTheDocument()
    expect(screen.getByDisplayValue('node')).toBeInTheDocument()
    expect(screen.getByDisplayValue('index.js')).toBeInTheDocument()
    expect(screen.getByDisplayValue('FOO')).toBeInTheDocument()
    expect(screen.getByDisplayValue('bar')).toBeInTheDocument()
  })

  it('masks env and header values until revealed (M-002)', () => {
    const props = baseProps()
    props.editingKey = 'srv1'
    props.initialData = {
      command: 'node',
      args: [],
      env: { API_TOKEN: 'sk-secret-12345' },
      type: 'stdio',
    }
    render(<AddEditMCPServer {...props} />)
    const value = screen.getByDisplayValue('sk-secret-12345')
    expect(value).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: 'common:a11y.reveal' }))
    expect(value).toHaveAttribute('type', 'text')
    fireEvent.click(screen.getByRole('button', { name: 'common:a11y.hide' }))
    expect(value).toHaveAttribute('type', 'password')
  })

  it('masks header values of a remote server (M-002)', () => {
    const props = baseProps()
    props.editingKey = 'remote'
    props.initialData = {
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer abc123' },
      type: 'http',
    }
    render(<AddEditMCPServer {...props} />)
    expect(screen.getByDisplayValue('Bearer abc123')).toHaveAttribute('type', 'password')
  })

  it('disables Save when server name is empty (form mode)', () => {
    render(<AddEditMCPServer {...baseProps()} />)
    const saveBtn = screen.getByText('mcp-servers:save').closest('button')!
    expect(saveBtn).toBeDisabled()
  })

  it('enables Save after typing a name and calls onSave with stdio config', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.change(
      screen.getByPlaceholderText('mcp-servers:enterServerName'),
      { target: { value: 'myServer' } }
    )
    fireEvent.change(
      screen.getByPlaceholderText('mcp-servers:enterCommand'),
      { target: { value: 'node' } }
    )
    const saveBtn = screen.getByText('mcp-servers:save').closest('button')!
    expect(saveBtn).not.toBeDisabled()
    fireEvent.click(saveBtn)
    expect(props.onSave).toHaveBeenCalledTimes(1)
    const [name, cfg] = props.onSave.mock.calls[0]
    expect(name).toBe('myServer')
    expect(cfg.type).toBe('stdio')
    expect(cfg.command).toBe('node')
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  it('saves a working directory for a stdio server and prefills it on edit', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.change(
      screen.getByPlaceholderText('mcp-servers:enterServerName'),
      { target: { value: 'withCwd' } }
    )
    fireEvent.change(screen.getByPlaceholderText('mcp-servers:enterCommand'), {
      target: { value: 'node' },
    })
    fireEvent.change(screen.getByPlaceholderText('mcp-servers:cwdPlaceholder'), {
      target: { value: '  /srv/tools ' },
    })
    fireEvent.click(screen.getByText('mcp-servers:save').closest('button')!)
    expect(props.onSave.mock.calls[0][1].cwd).toBe('/srv/tools')
  })

  it('leaves cwd out when the field is blank', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.change(
      screen.getByPlaceholderText('mcp-servers:enterServerName'),
      { target: { value: 'plain' } }
    )
    fireEvent.change(screen.getByPlaceholderText('mcp-servers:enterCommand'), {
      target: { value: 'node' },
    })
    fireEvent.click(screen.getByText('mcp-servers:save').closest('button')!)
    expect(props.onSave.mock.calls[0][1].cwd).toBeUndefined()
  })

  it('switches transport to HTTP and saves URL-based config', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.change(
      screen.getByPlaceholderText('mcp-servers:enterServerName'),
      { target: { value: 'httpSrv' } }
    )
    fireEvent.click(screen.getByLabelText('HTTP'))
    fireEvent.change(screen.getByPlaceholderText('integrations:mcpDialog.urlPlaceholder'), {
      target: { value: 'https://api.example.com' },
    })
    fireEvent.click(screen.getByText('mcp-servers:save'))
    const [name, cfg] = props.onSave.mock.calls[0]
    expect(name).toBe('httpSrv')
    expect(cfg.type).toBe('http')
    expect(cfg.url).toBe('https://api.example.com')
    expect(cfg.command).toBe('')
    expect(cfg.args).toEqual([])
  })

  it('cancel button closes the dialog without saving', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.click(screen.getByText('common:cancel'))
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
    expect(props.onSave).not.toHaveBeenCalled()
  })

  it('shows JSON error when JSON mode payload is not an object', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    // Toggle JSON mode — title="integrations:mcpDialog.jsonToggle"
    const toggle = document.querySelector('[title="integrations:mcpDialog.jsonToggle"]')!
    // Its word needs its own width: as a 44px square it ran under the dialog's X.
    expect(toggle).toHaveClass('pointer-coarse:h-11')
    expect(toggle).not.toHaveClass('pointer-coarse:size-11')
    fireEvent.click(toggle)
    const editor = screen.getByTestId('code-editor') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '"not-an-object"' } })
    fireEvent.click(screen.getByText('mcp-servers:save'))
    expect(
      screen.getByText('mcp-servers:editJson.errorFormat')
    ).toBeInTheDocument()
    expect(props.onSave).not.toHaveBeenCalled()
  })

  it('shows JSON error when payload looks like bare server config (has command)', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.click(document.querySelector('[title="integrations:mcpDialog.jsonToggle"]')!)
    fireEvent.change(screen.getByTestId('code-editor'), {
      target: { value: JSON.stringify({ command: 'node' }) },
    })
    fireEvent.click(screen.getByText('mcp-servers:save'))
    expect(
      screen.getByText('mcp-servers:editJson.errorMissingServerNameKey')
    ).toBeInTheDocument()
  })

  it('saves each server entry from valid JSON payload', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.click(document.querySelector('[title="integrations:mcpDialog.jsonToggle"]')!)
    const payload = {
      s1: { command: 'c1', args: [], type: 'stdio' },
      s2: { command: 'c2', args: [], type: 'stdio' },
    }
    fireEvent.change(screen.getByTestId('code-editor'), {
      target: { value: JSON.stringify(payload) },
    })
    fireEvent.click(screen.getByText('mcp-servers:save'))
    expect(props.onSave).toHaveBeenCalledTimes(2)
    expect(props.onSave.mock.calls[0][0]).toBe('s1')
    expect(props.onSave.mock.calls[1][0]).toBe('s2')
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  describe('form validation', () => {
    const typeName = (value: string) =>
      fireEvent.change(
        screen.getByPlaceholderText('mcp-servers:enterServerName'),
        { target: { value } }
      )

    it('blocks save, marks the field invalid and focuses the first invalid field', () => {
      const props = baseProps()
      render(<AddEditMCPServer {...props} />)
      typeName('myServer')
      // No command entered for a stdio server.
      fireEvent.click(screen.getByText('mcp-servers:save'))

      expect(props.onSave).not.toHaveBeenCalled()
      expect(props.onOpenChange).not.toHaveBeenCalled()

      const command = screen.getByPlaceholderText('mcp-servers:enterCommand')
      expect(command).toHaveAttribute('aria-invalid', 'true')
      const describedBy = command.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      expect(document.getElementById(describedBy!)).toHaveTextContent(
        'mcp-servers:validation.commandRequired'
      )
      expect(document.activeElement).toBe(command)
      // The command field is labelled, not just placeholdered.
      expect(screen.getByLabelText('mcp-servers:command')).toBe(command)
    })

    it('clears the error once the field is fixed and then saves', () => {
      const props = baseProps()
      render(<AddEditMCPServer {...props} />)
      typeName('myServer')
      fireEvent.click(screen.getByText('mcp-servers:save'))
      fireEvent.change(screen.getByPlaceholderText('mcp-servers:enterCommand'), {
        target: { value: 'uvx' },
      })
      expect(
        screen.queryByText('mcp-servers:validation.commandRequired')
      ).not.toBeInTheDocument()
      fireEvent.click(screen.getByText('mcp-servers:save'))
      expect(props.onSave).toHaveBeenCalledTimes(1)
    })

    it('rejects a name that is already configured', () => {
      const props = { ...baseProps(), existingNames: ['github'] }
      render(<AddEditMCPServer {...props} />)
      typeName('github')
      fireEvent.change(screen.getByPlaceholderText('mcp-servers:enterCommand'), {
        target: { value: 'npx' },
      })
      fireEvent.click(screen.getByText('mcp-servers:save'))
      expect(props.onSave).not.toHaveBeenCalled()
      const name = screen.getByPlaceholderText('mcp-servers:enterServerName')
      expect(name).toHaveAttribute('aria-invalid', 'true')
      expect(document.activeElement).toBe(name)
      expect(
        screen.getByText('mcp-servers:validation.nameDuplicate')
      ).toBeInTheDocument()
    })

    it('lets an edited server keep its own name', () => {
      const props = {
        ...baseProps(),
        editingKey: 'github',
        existingNames: ['github'],
        initialData: { command: 'npx', args: [], env: {}, type: 'stdio' },
      }
      render(<AddEditMCPServer {...props} />)
      fireEvent.click(screen.getByText('mcp-servers:save'))
      expect(props.onSave).toHaveBeenCalledWith('github', expect.anything())
    })

    it('requires an http(s) URL for remote transports', () => {
      const props = baseProps()
      render(<AddEditMCPServer {...props} />)
      typeName('remote')
      fireEvent.click(screen.getByLabelText('HTTP'))
      fireEvent.change(screen.getByPlaceholderText('integrations:mcpDialog.urlPlaceholder'), {
        target: { value: 'ftp://example.com' },
      })
      fireEvent.click(screen.getByText('mcp-servers:save'))
      expect(props.onSave).not.toHaveBeenCalled()
      const url = screen.getByPlaceholderText('integrations:mcpDialog.urlPlaceholder')
      expect(url).toHaveAttribute('aria-invalid', 'true')
      expect(document.activeElement).toBe(url)
      expect(
        screen.getByText('mcp-servers:validation.urlScheme')
      ).toBeInTheDocument()
    })

    it('shows warnings without blocking save', () => {
      const props = baseProps()
      render(<AddEditMCPServer {...props} />)
      typeName('warned')
      fireEvent.change(screen.getByPlaceholderText('mcp-servers:enterCommand'), {
        target: { value: 'npx -y some-server' },
      })
      expect(
        screen.getByText('mcp-servers:validation.commandHasSpaces')
      ).toBeInTheDocument()
      fireEvent.click(screen.getByText('mcp-servers:save'))
      expect(props.onSave).toHaveBeenCalledTimes(1)
    })
  })

  it('rejects JSON where a server declares an invalid transport type', () => {
    const props = baseProps()
    render(<AddEditMCPServer {...props} />)
    fireEvent.click(document.querySelector('[title="integrations:mcpDialog.jsonToggle"]')!)
    fireEvent.change(screen.getByTestId('code-editor'), {
      target: {
        value: JSON.stringify({ s1: { command: 'c', type: 'nope' } }),
      },
    })
    fireEvent.click(screen.getByText('mcp-servers:save'))
    expect(props.onSave).not.toHaveBeenCalled()
    // Error message key includes interpolation vars
    expect(
      screen.getByText(/mcp-servers:editJson\.errorInvalidType/)
    ).toBeInTheDocument()
  })
})

describe('AddEditMCPServer JSON duplicate names (#221)', () => {
  beforeEach(() => vi.clearAllMocks())

  const pasteJson = (value: unknown) => {
    fireEvent.click(document.querySelector('[title="integrations:mcpDialog.jsonToggle"]')!)
    fireEvent.change(screen.getByTestId('code-editor'), {
      target: { value: JSON.stringify(value) },
    })
    fireEvent.click(screen.getByText('mcp-servers:save'))
  }

  it('rejects pasted JSON whose key names an existing server', () => {
    const props = { ...baseProps(), existingNames: ['github'] }
    render(<AddEditMCPServer {...props} />)
    pasteJson({ github: { command: 'other-cmd' } })

    expect(props.onSave).not.toHaveBeenCalled()
    expect(props.onOpenChange).not.toHaveBeenCalledWith(false)
    expect(
      screen.getByText(/mcp-servers:editJson\.errorNameDuplicate.*github/)
    ).toBeInTheDocument()
  })

  it('saves nothing when any pasted entry is a duplicate', () => {
    const props = { ...baseProps(), existingNames: ['github'] }
    render(<AddEditMCPServer {...props} />)
    pasteJson({ fresh: { command: 'a' }, github: { command: 'b' } })

    expect(props.onSave).not.toHaveBeenCalled()
  })

  describe('optional server presets', () => {
    it('offers presets in add mode but not when editing', () => {
      const { unmount } = render(<AddEditMCPServer {...baseProps()} />)
      expect(
        screen.getByText('mcp-servers:presets.rivalsearchLocal.label')
      ).toBeInTheDocument()
      unmount()
      const props = baseProps()
      props.editingKey = 'srv1'
      props.initialData = { command: 'node', args: [], env: {}, type: 'stdio' }
      render(<AddEditMCPServer {...props} />)
      expect(
        screen.queryByText('mcp-servers:presets.rivalsearchLocal.label')
      ).not.toBeInTheDocument()
    })

    it('prefills the self-hosted preset without saving it', () => {
      const props = baseProps()
      render(<AddEditMCPServer {...props} />)
      fireEvent.click(
        screen.getByText('mcp-servers:presets.rivalsearchLocal.label')
      )
      expect(screen.getByDisplayValue('RivalSearchMCP')).toBeInTheDocument()
      expect(screen.getByDisplayValue('uv')).toBeInTheDocument()
      expect(screen.getByDisplayValue('server.py')).toBeInTheDocument()
      expect(
        screen.getByText('mcp-servers:presets.rivalsearchLocal.note')
      ).toBeInTheDocument()
      expect(props.onSave).not.toHaveBeenCalled()
    })

    it('prefills the hosted preset as http with the third-party warning', () => {
      render(<AddEditMCPServer {...baseProps()} />)
      fireEvent.click(
        screen.getByText('mcp-servers:presets.rivalsearchHosted.label')
      )
      expect(
        screen.getByDisplayValue('https://RivalSearchMCP.fastmcp.app/mcp')
      ).toBeInTheDocument()
      expect(
        screen.getByText('mcp-servers:presets.rivalsearchHosted.note')
      ).toBeInTheDocument()
    })

    it('does not reuse a name that already exists', () => {
      render(
        <AddEditMCPServer {...baseProps()} existingNames={['RivalSearchMCP']} />
      )
      fireEvent.click(
        screen.getByText('mcp-servers:presets.rivalsearchLocal.label')
      )
      expect(screen.getByDisplayValue('RivalSearchMCP-2')).toBeInTheDocument()
    })
  })
})
