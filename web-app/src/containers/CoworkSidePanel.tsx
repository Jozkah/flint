import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ArrowLeft, Maximize2, Minimize2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/ui/icon'
import { Frame, FrameBody, FrameHeader } from '@/components/ui/frame'
import { cn } from '@/lib/utils'
import {
  PANEL_DEFAULT_W,
  PANEL_MIN_W,
  clampPanelWidth,
  expandedPanelWidth,
  maxPanelWidth,
  readStoredWidth,
  toggledPanelWidth,
  writeStoredWidth,
} from '@/lib/inspectorWidth'
import { useTranslation } from '@/i18n/react-i18next-compat'

type CoworkSidePanelProps = {
  title: ReactNode
  leading?: ReactNode
  summary?: ReactNode
  /** Right-aligned beside the title, e.g. the branch the changes are on. */
  aside?: ReactNode
  children: ReactNode
  onClose: () => void
  /** For content that has a title bar of its own: none is drawn here. */
  untitled?: boolean
  /** Lets a panel identify itself to the smoke harness. */
  'data-testid'?: string
}

/**
 * How the Cowork output panel sits on the page.
 *
 * - `docked`: beside the conversation (wide windows).
 * - `drawer`: over the conversation from the right edge (below 1100px).
 * - `full`: the whole width, one view at a time (phones).
 */
export type InspectorLayout = 'docked' | 'drawer' | 'full'

type InspectorState = {
  layout: InspectorLayout
  /** Shared by every panel, so switching tabs keeps the chosen width. */
  width: number
  setWidth: (width: number) => void
  expanded: boolean
  setExpanded: (next: boolean | ((value: boolean) => boolean)) => void
  /** The space the rail shares with the conversation, as last measured. */
  container: number
  setContainer: (width: number) => void
}

const KEY_STEP = 24

const InspectorContext = createContext<InspectorState | null>(null)

/**
 * Holds the output panel's layout, width and expansion for the page. Mounted
 * for as long as Cowork is, so closing and reopening a panel keeps its width;
 * the width is also remembered across restarts.
 * Panels rendered without it (their own tests) keep their original docked,
 * self-sized behaviour.
 */
export function CoworkInspectorProvider({
  layout,
  children,
}: {
  layout: InspectorLayout
  children: ReactNode
}) {
  const [width, setWidthState] = useState(
    () => readStoredWidth() ?? PANEL_DEFAULT_W
  )
  const [expanded, setExpanded] = useState(false)
  const [container, setContainer] = useState(0)
  const containerRef = useRef(0)
  containerRef.current = container
  const setWidth = useCallback((next: number) => {
    const clamped = clampPanelWidth(next, containerRef.current)
    setWidthState(clamped)
    writeStoredWidth(clamped)
  }, [])
  return (
    <InspectorContext.Provider
      value={{
        layout,
        // A window made narrower than when the width was chosen shows the
        // widest the rail may now be, without forgetting the choice.
        width: clampPanelWidth(width, container),
        setWidth,
        expanded,
        setExpanded,
        container,
        setContainer,
      }}
    >
      {children}
    </InspectorContext.Provider>
  )
}

/** Pointer and keyboard resizing for the panel's left edge. */
export function useResizeHandle(state: {
  width: number
  setWidth: (width: number) => void
  expanded: boolean
  setExpanded: (next: boolean) => void
  container: number
}) {
  const { width, setWidth, expanded, setExpanded, container } = state
  const dragging = useRef(false)
  const startX = useRef(0)
  const startW = useRef(0)

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // The second press of a double-click is the toggle, not a drag.
      if (e.detail > 1) return
      e.preventDefault()
      dragging.current = true
      startX.current = e.clientX
      startW.current = expanded ? expandedPanelWidth(container) : width
      if (expanded) setExpanded(false)
      const onMove = (ev: PointerEvent) => {
        if (!dragging.current) return
        const delta = startX.current - ev.clientX // left edge -> drag left = wider
        setWidth(startW.current + delta)
      }
      const onUp = () => {
        dragging.current = false
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [expanded, width, setWidth, setExpanded, container]
  )

  // Default width and wide, one gesture apart.
  const onDoubleClick = useCallback(() => {
    setExpanded(false)
    setWidth(toggledPanelWidth(width, container))
  }, [width, container, setWidth, setExpanded])

  // The keyboard alternative to dragging: the handle is focusable and moves
  // with the arrow keys, Home and End, like any other separator.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? KEY_STEP * 4 : KEY_STEP
    let next: number | null = null
    if (e.key === 'ArrowLeft') next = width + step
    else if (e.key === 'ArrowRight') next = width - step
    else if (e.key === 'Home') next = PANEL_MIN_W
    else if (e.key === 'End') next = maxPanelWidth(container)
    else if (e.key === 'Enter') next = toggledPanelWidth(width, container)
    if (next === null) return
    e.preventDefault()
    setExpanded(false)
    setWidth(next)
  }

  return { onPointerDown, onKeyDown, onDoubleClick }
}

export function ResizeHandle({
  width,
  max,
  onPointerDown,
  onKeyDown,
  onDoubleClick,
}: {
  width: number
  max: number
  onPointerDown: (e: React.PointerEvent) => void
  onKeyDown: (e: React.KeyboardEvent) => void
  onDoubleClick: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('common:rail.resize')}
      title={t('common:rail.resizeHint')}
      aria-valuemin={PANEL_MIN_W}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
      className="absolute inset-y-3 -left-2.5 z-10 w-2 cursor-col-resize touch-none rounded-full bg-transparent outline-none transition-colors hover:bg-border-strong/60 focus-visible:bg-ring/40"
    />
  )
}

/**
 * Follows the width of the element the frame sits in -- the row it shares
 * with the conversation -- so the clamp tracks the window.
 */
function useContainerWidth(
  frame: React.RefObject<HTMLElement | null>,
  report: ((width: number) => void) | undefined
) {
  useLayoutEffect(() => {
    const parent = frame.current?.parentElement
    if (!parent || !report) return
    const measure = () => report(Math.round(parent.clientWidth))
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [frame, report])
}
/**
 * How far the drawer must stay off the bottom of its container so it ends
 * above the conversation's composer rather than covering it. Zero when not a
 * drawer or when there is no composer beside it.
 *
 * The composer is found by its `data-composer` mark inside the drawer's
 * positioned container and followed with a ResizeObserver, since it grows
 * with its text and attachments.
 */
function useComposerClearance(
  frame: React.RefObject<HTMLElement | null>,
  active: boolean
): number {
  const [clearance, setClearance] = useState(0)
  useLayoutEffect(() => {
    const el = frame.current
    const container = el?.offsetParent ?? el?.parentElement
    if (!active || !container) {
      setClearance(0)
      return
    }
    const composer = container.querySelector<HTMLElement>('[data-composer]')
    if (!composer) {
      setClearance(0)
      return
    }
    const measure = () => {
      const box = container.getBoundingClientRect()
      const top = composer.getBoundingClientRect().top
      // A small gap so the drawer's shadow does not sit on the composer.
      setClearance(Math.max(0, Math.round(box.bottom - top + 8)))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(composer)
    observer.observe(container)
    return () => observer.disconnect()
  }, [frame, active])
  return clearance
}

/**
 * The output panel's frame: the rail tabs over whichever panel is open, docked
 * beside the conversation, as a drawer over it, or as the whole view.
 */
export function CoworkInspectorFrame({
  tabs,
  onBack,
  onDismiss,
  bare = false,
  children,
}: {
  tabs: ReactNode
  /** Returns to the conversation in the `full` layout. */
  onBack?: () => void
  /** Closes the panel: the drawer's scrim and Escape. */
  onDismiss: () => void
  /** On a phone the page header names the panel and goes back from it. */
  bare?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation()
  const state = useContext(InspectorContext)
  const layout = state?.layout ?? 'docked'
  const width = state?.width ?? PANEL_DEFAULT_W
  const expanded = state?.expanded ?? false
  const container = state?.container ?? 0
  const resize = useResizeHandle({
    width,
    setWidth: state?.setWidth ?? (() => {}),
    expanded,
    setExpanded: state?.setExpanded ?? (() => {}),
    container,
  })
  const full = layout === 'full'
  const drawer = layout === 'drawer'
  const frameRef = useRef<HTMLElement | null>(null)
  useContainerWidth(frameRef, state?.setContainer)
  // Expanded is near-full: everything but the conversation's minimum.
  const shownWidth = expanded ? expandedPanelWidth(container) : width
  // The drawer and its scrim end above the composer, so the input stays
  // reachable while the drawer is open.
  const clearance = useComposerClearance(frameRef, drawer)

  return (
    <>
      {drawer && (
        // Pointer-only convenience; the panel's own close button and Escape
        // are the keyboard routes, so the scrim stays out of the tab order.
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('common:rail.closeOverlay')}
          onClick={onDismiss}
          style={clearance ? { bottom: clearance } : undefined}
          className="absolute inset-0 z-20 cursor-default bg-scrim motion-safe:animate-in motion-safe:fade-in-0"
        />
      )}
      <Frame
        ref={frameRef}
        data-testid="cowork-inspector"
        data-layout={layout}
        onKeyDown={
          drawer
            ? (e) => {
                // Only for keys pressed inside the drawer itself: a menu
                // portalled out of it handles its own Escape.
                if (
                  e.key === 'Escape' &&
                  !e.defaultPrevented &&
                  e.currentTarget.contains(e.target as Node)
                ) {
                  e.stopPropagation()
                  onDismiss()
                }
              }
            : undefined
        }
        className={cn(
          'h-full min-h-0 overflow-visible motion-safe:animate-rise-in [animation-delay:60ms]',
          full ? 'w-full flex-1' : 'max-w-full shrink-0',
          bare && 'bg-transparent p-0 shadow-none',
          drawer &&
            'absolute inset-y-3 right-1 z-30 shadow-pop motion-safe:animate-in motion-safe:slide-in-from-right-8',
        )}
        style={{
          ...(full ? {} : { width: `${shownWidth}px` }),
          ...(drawer && clearance ? { bottom: clearance } : {}),
        }}
      >
        {!full && (
          <ResizeHandle
            width={shownWidth}
            max={expandedPanelWidth(container)}
            onPointerDown={resize.onPointerDown}
            onKeyDown={resize.onKeyDown}
            onDoubleClick={resize.onDoubleClick}
          />
        )}
        {!bare && <FrameHeader
          className="pointer-coarse:min-h-12"
          icon={
            full && onBack ? (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-my-1 -ml-1 pointer-coarse:size-11"
                onClick={onBack}
                aria-label={t('common:coworkLayout.back')}
                title={t('common:coworkLayout.back')}
              >
                <ArrowLeft className="size-4" aria-hidden />
              </Button>
            ) : (
              <Icon name="x-library" size={16} />
            )
          }
          title={t('common:coworkLayout.output')}
          // Expand and close belong to the output panel as a whole, so they
          // sit on its header rather than on whichever tab is open.
          actions={
            full ? undefined : (
              <span className="-my-1 flex items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground hover:text-foreground pointer-coarse:size-11"
                  onClick={() => state?.setExpanded((value) => !value)}
                  aria-label={expanded ? t('common:collapse') : t('common:expand')}
                  title={expanded ? t('common:collapse') : t('common:expand')}
                >
                  {expanded ? (
                    <Minimize2 className="size-4" aria-hidden />
                  ) : (
                    <Maximize2 className="size-4" aria-hidden />
                  )}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground hover:text-foreground pointer-coarse:size-11"
                  onClick={onDismiss}
                  aria-label={t('common:close')}
                  title={t('common:close')}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </span>
            )
          }
        />}
        <FrameBody
          className={cn(
            'min-h-0 overflow-hidden',
            bare && 'rounded-none border-0 bg-transparent'
          )}
        >
          {/* The panel switch: a muted well of tabs over the open panel. */}
          <div
            className={cn(
              'shrink-0 border-b border-dashed border-border bg-muted p-1.5',
              bare && 'rounded-xl border-0'
            )}
          >
            {tabs}
          </div>
          <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
        </FrameBody>
      </Frame>
    </>
  )
}

export function CoworkSidePanel({
  title,
  leading,
  summary,
  aside,
  children,
  onClose,
  untitled = false,
  'data-testid': testId,
}: CoworkSidePanelProps): React.ReactElement {
  const { t } = useTranslation()
  const framed = useContext(InspectorContext)
  const [localExpanded, setLocalExpanded] = useState(false)
  const [localWidth, setLocalWidth] = useState(PANEL_DEFAULT_W)
  const expanded = framed?.expanded ?? localExpanded
  const setExpanded = framed?.setExpanded ?? setLocalExpanded
  const resize = useResizeHandle({
    width: localWidth,
    setWidth: (w) => setLocalWidth(clampPanelWidth(w, 0)),
    expanded: localExpanded,
    setExpanded: setLocalExpanded,
    container: 0,
  })
  const iconButton =
    'text-muted-foreground hover:text-foreground pointer-coarse:size-11'

  return (
    <aside
      data-testid={testId}
      className={cn(
        'relative flex h-full min-w-0 flex-col bg-card',
        // Inside the frame the frame owns width, border and resizing.
        framed
          ? 'w-full'
          : cn(
              'max-w-full shrink-0 rounded-xl border-[0.8px] border-input',
              expanded && 'max-w-[80%]'
            )
      )}
      style={
        framed
          ? undefined
          : {
              width: `${expanded ? expandedPanelWidth(0) : localWidth}px`,
            }
      }
    >
      {!framed && (
        <ResizeHandle
          width={localWidth}
          max={maxPanelWidth(0)}
          onPointerDown={resize.onPointerDown}
          onKeyDown={resize.onKeyDown}
          onDoubleClick={resize.onDoubleClick}
        />
      )}
      {untitled ? null : framed ? (
        // Inside the output frame the panel's own row is a quiet sub-header:
        // what is shown, its totals, and one fact on the right. Expand and
        // close are on the frame.
        <div className="flex min-h-[41px] shrink-0 items-center gap-2 border-b border-dashed border-border px-3 py-2 text-[length:calc(var(--ui-font-base)*0.8125)] pointer-coarse:min-h-12">
          {leading}
          <span className="min-w-0 truncate font-semibold text-foreground">
            {title}
          </span>
          {summary}
          <span className="flex-1" />
          {aside}
        </div>
      ) : (
        <div className="flex min-h-[41px] shrink-0 items-center gap-2 border-b border-dashed border-border px-3 py-1.5 text-[length:calc(var(--ui-font-base)*0.8125)] pointer-coarse:h-12">
          {leading}
          <span className="min-w-0 flex-1 truncate text-[length:calc(var(--ui-font-base)*0.8125)] font-semibold text-foreground">
            {title}
          </span>
          {summary}
          {aside}
          <Button
            variant="ghost"
            size="icon-xs"
            className={iconButton}
            onClick={() => setExpanded((value) => !value)}
            aria-label={expanded ? t('common:collapse') : t('common:expand')}
            title={expanded ? t('common:collapse') : t('common:expand')}
          >
            {expanded ? (
              <Minimize2 className="size-4" aria-hidden />
            ) : (
              <Maximize2 className="size-4" aria-hidden />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className={iconButton}
            onClick={onClose}
            aria-label={t('common:close')}
          >
            <X className="size-4" aria-hidden />
          </Button>
        </div>
      )}
      {/* Each panel scrolls inside itself; the page never does. */}
      <div className="min-h-0 flex-1 overflow-auto [scrollbar-width:thin]">{children}</div>
    </aside>
  )
}
