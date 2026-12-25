import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { Pairing } from '../screens/Pairing'
import { memoryPairingStore } from '../api/storage'
import { RemoteCallError, type RemoteClient } from '../api/client'
import { hashToRoute, readPairingFragment, routeToHash } from '../state/router'
import { guessDeviceName } from '../ui/format'

function client(statuses: unknown[], pair?: () => Promise<unknown>) {
  const queue = [...statuses]
  return {
    pair: vi.fn(pair ?? (async () => ({ status: 'pending', pollId: 'poll1', confirmNumber: '482913' }))),
    pairStatus: vi.fn(async () => queue.shift() ?? { status: 'pending' }),
  } as unknown as RemoteClient & { pair: ReturnType<typeof vi.fn>; pairStatus: ReturnType<typeof vi.fn> }
}

describe('Pairing', () => {
  it('names the phone, shows the number, polls until confirmed and stores the token', async () => {
    const store = memoryPairingStore()
    const c = client([{ status: 'pending' }, { status: 'approved', token: 'tok', deviceId: 'd9' }])
    const onPaired = vi.fn()
    render(<Pairing code="abc" computer="Desk PC" client={c} store={store} onPaired={onPaired} pollMs={5} />)
    expect(screen.getByText('Pair with “Desk PC”?')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Name this device'), { target: { value: '  Jo’s Pixel ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByTestId('confirm-number')).toHaveTextContent('482 913')
    expect(c.pair).toHaveBeenCalledWith('abc', 'Jo’s Pixel')
    await waitFor(() => expect(onPaired).toHaveBeenCalled())
    expect(c.pairStatus).toHaveBeenCalledTimes(2)
    expect(store.get()).toMatchObject({ token: 'tok', deviceId: 'd9', deviceName: 'Jo’s Pixel', computerName: 'Desk PC' })
  })

  it('says so when the desktop declines', async () => {
    const store = memoryPairingStore()
    render(<Pairing code="abc" client={client([{ status: 'rejected' }])} store={store} onPaired={vi.fn()} pollMs={5} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('declined')
    expect(store.get()).toBeNull()
  })

  it('explains an expired or used code', async () => {
    const c = client([], async () => {
      throw new RemoteCallError('invalid_code', 'bad', 401)
    })
    render(<Pairing code="old" client={c} store={memoryPairingStore()} onPaired={vi.fn()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(await screen.findByRole('alert')).toHaveTextContent('wrong, expired or already used')
    // A dead link never works again, so the page asks for a code instead.
    expect(screen.getByLabelText('Pairing code')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
  })

  it('lets a link that could not be sent be tried again', async () => {
    let up = false
    const c = client([], async () => {
      if (!up) throw new RemoteCallError('network', "Can't reach your computer.")
      return { status: 'pending', pollId: 'p', confirmNumber: '111222' }
    })
    render(<Pairing code="abc" client={c} store={memoryPairingStore()} onPaired={vi.fn()} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach your computer")
    expect(screen.queryByLabelText('Pairing code')).toBeNull()
    up = true
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Pair' })))
    expect(await screen.findByTestId('confirm-number')).toHaveTextContent('111 222')
  })
})

describe('Pairing with a typed code', () => {
  const type = (value: string) => fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value } })
  const pairButton = () => screen.getByRole('button', { name: 'Pair' })

  it('waits for eight digits, sends them bare and learns the computer’s name', async () => {
    const store = memoryPairingStore()
    const onPaired = vi.fn()
    const c = client([{ status: 'pending' }, { status: 'approved', token: 'tok', deviceId: 'd9' }], async () => ({
      status: 'pending',
      pollId: 'p',
      confirmNumber: '482913',
      computerName: 'Desk PC',
    }))
    render(<Pairing client={c} store={store} onPaired={onPaired} pollMs={5} />)
    expect(screen.getByText("This device isn't paired")).toBeInTheDocument()
    expect(pairButton()).toBeDisabled()
    type('4829 137')
    expect(pairButton()).toBeDisabled()
    type('4829 1375')
    fireEvent.change(screen.getByLabelText('Name this device'), { target: { value: 'Laptop' } })
    fireEvent.click(pairButton())
    expect(await screen.findByTestId('confirm-number')).toHaveTextContent('482 913')
    expect(screen.getByText('Pair with “Desk PC”?')).toBeInTheDocument()
    expect(c.pair).toHaveBeenCalledWith('48291375', 'Laptop')
    await waitFor(() => expect(onPaired).toHaveBeenCalled())
    expect(store.get()).toMatchObject({ token: 'tok', computerName: 'Desk PC' })
  })

  it('reads the wide digits of a Japanese or Chinese keyboard, and sends on Enter', async () => {
    const c = client([])
    render(<Pairing client={c} store={memoryPairingStore()} onPaired={vi.fn()} />)
    type('４８２９－１３７')
    fireEvent.keyDown(screen.getByLabelText('Pairing code'), { key: 'Enter' })
    expect(c.pair).not.toHaveBeenCalled()
    type('４８２９－１３７５')
    fireEvent.keyDown(screen.getByLabelText('Pairing code'), { key: 'Enter' })
    await waitFor(() => expect(c.pair).toHaveBeenCalledWith('48291375', expect.any(String)))
  })

  it.each([
    ['invalid_code', 'wrong, expired or already used'],
    ['code_locked', 'Too many wrong codes'],
    ['rate_limited', 'Wait a few minutes'],
  ])('keeps what was typed and explains %s', async (error, text) => {
    const c = client([], async () => {
      throw new RemoteCallError(error, 'server words', 401)
    })
    render(<Pairing client={c} store={memoryPairingStore()} onPaired={vi.fn()} />)
    type('4829 1375')
    await act(async () => fireEvent.click(pairButton()))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.getByLabelText('Pairing code')).toHaveValue('4829 1375')
    expect(pairButton()).toBeEnabled()
  })
})

describe('routes and the pairing link', () => {
  it('reads the code and computer name from the fragment only', () => {
    expect(readPairingFragment('#pair=abc123&name=Desk%20PC')).toEqual({ code: 'abc123', computer: 'Desk PC' })
    expect(readPairingFragment('#pair=abc123')).toEqual({ code: 'abc123' })
    expect(readPairingFragment('#/cowork/w1')).toBeNull()
    expect(readPairingFragment('#pair=')).toBeNull()
  })

  it('round-trips routes through the hash', () => {
    for (const r of [
      { name: 'home' },
      { name: 'home', mode: 'cowork' },
      { name: 'cowork', id: 'a/b c' },
      { name: 'settings-sub', sub: 'jev' },
      { name: 'models' },
    ] as const) {
      expect(hashToRoute(routeToHash(r))).toEqual(r)
    }
    expect(hashToRoute('#/nonsense')).toEqual({ name: 'home' })
  })

  it('falls back to home for malformed percent-encoded routes', () => {
    expect(() => hashToRoute('#/chat/%E0%A4%A')).not.toThrow()
    expect(hashToRoute('#/chat/%E0%A4%A')).toEqual({ name: 'home' })
    expect(hashToRoute('#/settings/%')).toEqual({ name: 'home' })
  })

  it('guesses a readable phone name', () => {
    expect(guessDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone')
    expect(guessDeviceName('Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A)')).toBe('Pixel 9')
    expect(guessDeviceName('Mozilla/5.0 (Linux; Android 10; K)')).toBe('Android phone')
  })

  it('names a computer by its browser and system', () => {
    const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
    expect(guessDeviceName(win)).toBe('Chrome (Windows)')
    expect(guessDeviceName(`${win} Edg/142.0.0.0`)).toBe('Edge (Windows)')
    expect(guessDeviceName('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe('Firefox (Linux)')
    expect(guessDeviceName(mac)).toBe('Safari (Mac)')
    // An iPad says it is a Mac; only its touch screen gives it away.
    expect(guessDeviceName(mac, 5)).toBe('iPad')
    expect(guessDeviceName('something else')).toBe('Phone')
  })
})
