import { cn } from '@/lib/utils'
import { cloneElement, Fragment, isValidElement, useId, type ReactNode } from 'react'
import {
  settingTargetClasses,
  useSettingTarget,
} from '@/hooks/useSettingTarget'

type CardProps = {
  title?: string | ReactNode
  /** One sentence opening the group's panel, for groups that need it. */
  description?: string | ReactNode
  /** Rendered at the end of the title row: a count, a link, a small action. */
  aside?: ReactNode
  /** A small mark before the title. */
  icon?: ReactNode
  children?: ReactNode
  /** Free-form content above the rows, kept for callers that build their own header. */
  header?: ReactNode
  className?: string
  /** Classes for the panel that holds the rows. */
  bodyClassName?: string
  'data-testid'?: string
  /** Stable settings-search id for the whole group. */
  anchor?: string
}

type CardItemProps = {
  title?: string | ReactNode
  description?: string | ReactNode
  descriptionOutside?: string | ReactNode
  /**
   * Show a plain-text description in full instead of one clamped line (for
   * descriptions that carry a warning the reader must not miss).
   */
  wrapDescription?: boolean
  align?: 'start' | 'center' | 'end'
  actions?: ReactNode
  column?: boolean
  className?: string
  classNameWrapperAction?: string
  /**
   * Stable settings-search id for this row, e.g. `settings-appearance-theme`.
   *
   * Applied to the row's own element rather than a wrapper: the row draws its
   * divider with `last:border-b-0`, which is relative to its parent, so
   * wrapping it would make every row the last one and strip the dividers from
   * the whole group.
   */
  anchor?: string
}

/**
 * One setting inside a group (the design's `.srow`): the label and a readable
 * explanation on the left, its control on the right, rows parted by a dashed
 * hairline. On narrow screens the control wraps below the text instead of
 * squeezing it.
 */
export function CardItem({
  title,
  description,
  descriptionOutside,
  wrapDescription = false,
  className,
  classNameWrapperAction,
  align = 'center',
  column,
  actions,
  anchor,
}: CardItemProps) {
  const targetRef = useSettingTarget(anchor ?? '')
  const titleId = useId()
  const descriptionId = useId()
  // A lone control (a switch, a select) is named by the row's title and
  // described by its description, unless it already carries its own label:
  // unnamed switches failed axe's button-name check on the settings pages.
  const control =
    isValidElement<Record<string, unknown>>(actions) &&
    actions.type !== Fragment &&
    title &&
    !actions.props['aria-label'] &&
    !actions.props['aria-labelledby']
      ? cloneElement(actions, {
          'aria-labelledby': titleId,
          ...(description && !actions.props['aria-describedby']
            ? { 'aria-describedby': descriptionId }
            : {}),
        })
      : actions
  return (
    <>
      <div
        ref={anchor ? targetRef : undefined}
        id={anchor}
        data-setting-anchor={anchor}
        data-slot="setting-row"
        tabIndex={anchor ? -1 : undefined}
        className={cn(
          // Label and control share a line while both fit; a wide control
          // (a select, a path) wraps below the text on a narrow card.
          'flex flex-wrap justify-between gap-x-4 gap-y-2.5 border-b border-dashed border-border px-0.5 py-[11px] last:border-b-0',
          descriptionOutside && 'border-b-0',
          align === 'start' && 'items-start',
          align === 'center' && 'items-center',
          align === 'end' && 'items-end',
          column && 'flex-col flex-nowrap items-stretch gap-y-3',
          anchor && settingTargetClasses,
          className
        )}
      >
        {(title || description) && (
          <div
            className={cn(
              'flex min-w-0 flex-col gap-1.5',
              column ? 'flex-none' : 'flex-[1_1_10rem]'
            )}
          >
            {title && (
              <div id={titleId} className="text-[length:calc(var(--ui-font-base)*0.8125)] max-sm:text-[length:calc(var(--ui-font-base)*0.9375)] leading-tight font-medium text-foreground">
                {title}
              </div>
            )}
            {description && (
              <div
                id={descriptionId}
                // A plain-text explanation reads as up to two lines, whole on hover;
                // assistive tech still gets all of it through the control's
                // aria-describedby. Rich descriptions (lists, links) show in
                // full.
                title={
                  typeof description === 'string' && !wrapDescription ? description : undefined
                }
                className={cn(
                  'text-xs leading-[1.4] text-muted-foreground max-sm:text-[length:calc(var(--ui-font-base)*0.8125)]',
                  // Touch has no hover to read the rest with, so a phone shows it all.
                  typeof description === 'string' &&
                    !wrapDescription &&
                    'line-clamp-2 text-pretty max-sm:line-clamp-none'
                )}
              >
                {description}
              </div>
            )}
          </div>
        )}
        {actions && (
          <div
            data-slot="setting-control"
            className={cn(
              // A switch stays beside its name, at any width.
              'has-[>[role=switch]:only-child]:w-auto has-[>*:only-child>[role=switch]:only-child]:w-auto',
              'flex w-full min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2 text-[length:calc(var(--ui-font-base)*0.8125)] text-fg-2 sm:w-auto sm:max-w-[58%] sm:justify-end',
              classNameWrapperAction,
              column && 'w-full sm:max-w-none sm:justify-start'
            )}
          >
            {control}
          </div>
        )}
      </div>
      {descriptionOutside && (
        <div className="border-b border-dashed border-border pb-3 text-xs leading-[1.4] text-muted-foreground last:border-b-0">
          {descriptionOutside}
        </div>
      )}
    </>
  )
}

/**
 * A settings group, drawn as the design's Frame: a muted shell carrying the
 * group title, and a raised inner panel holding the rows. The optional
 * description opens the panel as one muted sentence.
 */
export function Card({
  title,
  description,
  aside,
  icon,
  children,
  header,
  className,
  bodyClassName,
  'data-testid': testId,
  anchor,
}: CardProps) {
  const targetRef = useSettingTarget(anchor ?? '')
  return (
    <section
      ref={anchor ? targetRef : undefined}
      id={anchor}
      data-setting-anchor={anchor}
      tabIndex={anchor ? -1 : undefined}
      data-testid={testId}
      data-slot="frame"
      className={cn(
        'relative flex w-full min-w-0 flex-col overflow-clip rounded-xl bg-muted p-1 text-fg-2 shadow-[inset_0_0_0_0.8px_var(--border)]',
        anchor && settingTargetClasses,
        anchor && 'rounded-xl',
        className
      )}
    >
      {(title || aside) && (
        <header
          data-slot="frame-header"
          className="flex min-h-[30px] w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 p-2"
        >
          {title && (
            <h2 className="flex min-w-0 items-center gap-3 text-sm leading-none font-medium text-secondary-foreground">
              {icon && (
                <span className="flex shrink-0 text-muted-foreground [&_svg:not([class*='size-'])]:size-4">
                  {icon}
                </span>
              )}
              {title}
            </h2>
          )}
          {aside && (
            <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 text-base leading-none text-muted-foreground">
              {aside}
            </div>
          )}
        </header>
      )}
      <div
        data-slot="frame-body"
        className={cn(
          'relative flex min-w-0 flex-col rounded-xl border-[0.8px] border-input bg-card p-3.5',
          bodyClassName
        )}
      >
        {description && (
          <p className="mb-1.5 text-[length:calc(var(--ui-font-base)*0.78125)] leading-normal text-muted-foreground">
            {description}
          </p>
        )}
        {header && header}
        {children}
      </div>
    </section>
  )
}
