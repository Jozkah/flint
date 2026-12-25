import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { Button } from '../button'

describe('Button', () => {
  // The look stays; on a touch screen the button answers in 44px around itself.
  it('is easy to hit with a finger at every size', () => {
    const sizes = ['default', 'xs', 'sm', 'lg', 'icon', 'icon-xs', 'icon-sm', 'icon-lg'] as const
    render(<>{sizes.map((s) => <Button key={s} size={s} variant="outline">{s}</Button>)}</>)
    for (const s of sizes) expect(screen.getByRole('button', { name: s })).toHaveClass('touch-target', 'relative')
  })

  // Clipped, a small primary button would lose the area around it.
  it('does not clip a primary button’s touch area, whatever its size', () => {
    render(<><Button size="xs">Tiny</Button><Button size="icon">Icon</Button><Button size="icon-xs">Dot</Button></>)
    for (const name of ['Tiny', 'Icon', 'Dot'])
      expect(screen.getByRole('button', { name })).toHaveClass('touch-target', 'pointer-coarse:overflow-visible')
  })

  // Side by side a primary and a quiet button must match in height.
  it('makes every text button 44px tall on touch', () => {
    render(<><Button>Save</Button><Button size="sm">Small</Button><Button size="xs">Tiny</Button><Button variant="outline">Other</Button></>)
    expect(screen.getByRole('button', { name: 'Save' })).toHaveClass('pointer-coarse:min-h-11')
    expect(screen.getByRole('button', { name: 'Small' })).toHaveClass('pointer-coarse:min-h-11')
    expect(screen.getByRole('button', { name: 'Tiny' })).not.toHaveClass('pointer-coarse:min-h-11')
    expect(screen.getByRole('button', { name: 'Other' })).toHaveClass('pointer-coarse:min-h-11')
  })

  it('renders button with children', () => {
    render(<Button>Click me</Button>)

    expect(screen.getByRole('button')).toBeInTheDocument()
    expect(screen.getByText('Click me')).toBeInTheDocument()
  })

  it('applies default variant classes', () => {
    render(<Button>Default Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass(
      'bg-grad',
      'text-on-grad',
      'border-primary'
    )
  })

  it('applies destructive variant classes', () => {
    render(<Button variant="destructive">Destructive Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass(
      'bg-destructive/12',
      'text-destructive-text',
      'hover:bg-destructive/18'
    )
  })

  it('applies link variant classes', () => {
    render(<Button variant="link">Link Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('underline-offset-4', 'hover:underline')
  })

  it('applies default size classes', () => {
    render(<Button>Default Size</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('h-8', 'pl-2.5')
  })

  it('applies small size classes', () => {
    render(<Button size="sm">Small Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('h-7', 'px-2.5')
  })

  it('applies large size classes', () => {
    render(<Button size="lg">Large Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('h-9', 'px-3.5')
  })

  it('applies icon size classes', () => {
    render(<Button size="icon">Icon</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('size-8')
  })

  it('handles click events', async () => {
    const handleClick = vi.fn()
    const user = userEvent.setup()

    render(<Button onClick={handleClick}>Click me</Button>)

    await user.click(screen.getByRole('button'))

    expect(handleClick).toHaveBeenCalledTimes(1)
  })

  it('can be disabled', () => {
    render(<Button disabled>Disabled Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toBeDisabled()
    expect(button).toHaveClass(
      'disabled:pointer-events-none',
      'disabled:opacity-45'
    )
  })

  it('does not trigger click when disabled', async () => {
    const handleClick = vi.fn()
    const user = userEvent.setup()

    render(
      <Button disabled onClick={handleClick}>
        Disabled Button
      </Button>
    )

    await user.click(screen.getByRole('button'))

    expect(handleClick).not.toHaveBeenCalled()
  })

  it('forwards ref correctly', () => {
    const ref = vi.fn()

    render(<Button ref={ref}>Button with ref</Button>)

    expect(ref).toHaveBeenCalledWith(expect.any(HTMLButtonElement))
  })

  it('accepts custom className', () => {
    render(<Button className="custom-class">Custom Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass('custom-class')
  })

  it('accepts custom props', () => {
    render(
      <Button data-testid="custom-button" type="submit">
        Custom Button
      </Button>
    )

    const button = screen.getByTestId('custom-button')
    expect(button).toHaveAttribute('type', 'submit')
  })

  it('renders as different element when asChild is true', () => {
    render(
      <Button asChild>
        <a href="/test">Link Button</a>
      </Button>
    )

    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', '/test')
    expect(link).toHaveClass('bg-grad', 'text-on-grad') // Should inherit button classes
  })

  it('combines variant and size classes correctly', () => {
    render(
      <Button variant="destructive" size="lg">
        Large Destructive Button
      </Button>
    )

    const button = screen.getByRole('button')
    expect(button).toHaveClass('bg-destructive/12', 'text-destructive-text') // destructive variant
    expect(button).toHaveClass('h-9', 'px-3.5') // large size
  })

  it('handles keyboard events', () => {
    const handleKeyDown = vi.fn()

    render(<Button onKeyDown={handleKeyDown}>Keyboard Button</Button>)

    const button = screen.getByRole('button')
    fireEvent.keyDown(button, { key: 'Enter' })

    expect(handleKeyDown).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'Enter',
      })
    )
  })

  it('supports focus events', () => {
    const handleFocus = vi.fn()
    const handleBlur = vi.fn()

    render(
      <Button onFocus={handleFocus} onBlur={handleBlur}>
        Focus Button
      </Button>
    )

    const button = screen.getByRole('button')
    fireEvent.focus(button)
    fireEvent.blur(button)

    expect(handleFocus).toHaveBeenCalledTimes(1)
    expect(handleBlur).toHaveBeenCalledTimes(1)
  })

  it('applies focus-visible styling', () => {
    render(<Button>Focus Button</Button>)

    const button = screen.getByRole('button')
    expect(button).toHaveClass(
      'focus-visible:ring-[3px]',
      'focus-visible:ring-ring/40'
    )
  })
})
