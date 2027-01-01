import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** One line in the corner of the page, where a browser says what it is doing. */
export function CornerNote({ className, ...props }: ComponentProps<'p'>) {
  return (
    <p
      {...props}
      className={cn(
        'absolute bottom-0 left-0 max-w-[75%] truncate rounded-tr-lg border-t border-r border-border bg-popover/95 px-2.5 py-1 text-xs text-muted-foreground',
        className
      )}
    />
  )
}
