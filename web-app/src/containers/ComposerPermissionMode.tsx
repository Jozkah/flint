import { Check, ShieldAlert } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useToolApproval } from '@/hooks/useToolApproval'
import { useToolApprovalRequests } from '@/hooks/useToolApprovalRequests'
import { confirmBypass } from '@/lib/bypassConfirm'
import {
  resolvePermissionMode,
  type PermissionMode,
} from '@/lib/chatPermissionMode'
import { cn } from '@/lib/utils'

const NAME: Record<PermissionMode, string> = {
  ask: 'permissions:chatMode.ask',
  'auto-approve': 'permissions:chatMode.auto',
  bypass: 'permissions:chatMode.bypass',
}

const DESCRIPTION: Record<PermissionMode, string> = {
  ask: 'permissions:chatMode.askDesc',
  'auto-approve': 'permissions:chatMode.autoDesc',
  bypass: 'permissions:chatMode.bypassDesc',
}

/**
 * The chat's tool permission mode, docked under the composer beside the
 * effort and the model: Ask, Auto or Bypass for this conversation, or the
 * default from Settings > Permissions. A switch applies to the cards already
 * waiting in the chat as well as to later calls.
 */
export function ComposerPermissionMode({ threadId }: { threadId: string }) {
  const { t } = useTranslation()
  const defaultMode = useToolApproval((s) => s.permissionMode)
  const own = useToolApproval((s) => s.threadPermissionModes[threadId])
  const setThreadMode = useToolApproval((s) => s.setThreadPermissionMode)
  const mode = resolvePermissionMode(
    defaultMode,
    own ? { [threadId]: own } : undefined,
    threadId
  )

  const choose = async (next: PermissionMode | null) => {
    const target = next ?? defaultMode
    if (
      target === 'bypass' &&
      mode !== 'bypass' &&
      !(await confirmBypass(t('permissions:chatMode.bypassWarning')))
    ) {
      return
    }
    setThreadMode(threadId, next)
    useToolApprovalRequests.getState().applyModeToPending(threadId)
  }

  const item = (
    key: string,
    selected: boolean,
    label: string,
    description: string,
    next: PermissionMode | null,
    warn = false
  ) => (
    <DropdownMenuItem
      key={key}
      role="menuitemradio"
      aria-checked={selected}
      data-testid={`composer-permission-mode-${key}`}
      className="items-start"
      onSelect={() => void choose(next)}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn('text-sm', warn && 'text-destructive')}>
          {label}
        </span>
        <span className="text-xs text-muted-foreground">{description}</span>
      </span>
      {selected && <Check aria-hidden className="mt-0.5 size-4 shrink-0" />}
    </DropdownMenuItem>
  )

  const label = t(NAME[mode])
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="composer-permission-mode"
          data-mode={mode}
          aria-label={`${t('permissions:chatMode.label')}: ${label}`}
          title={t('permissions:chatMode.label')}
          // The same quiet look as the effort and model beside it; Bypass is
          // the one state drawn in the warning colour, so it is never missed.
          className={cn(
            'flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none transition-colors duration-150 hover:bg-hover-row data-[state=open]:bg-hover-row focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:h-11',
            mode === 'bypass' && 'text-destructive'
          )}
        >
          {mode === 'bypass' && <ShieldAlert aria-hidden className="size-3.5" />}
          {label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-72">
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          {t('permissions:chatMode.menuTitle')}
        </DropdownMenuLabel>
        {item(
          'default',
          own === undefined,
          t('permissions:chatMode.useDefault', { mode: t(NAME[defaultMode]) }),
          t('permissions:chatMode.useDefaultDesc'),
          null
        )}
        <DropdownMenuSeparator />
        {item('ask', own === 'ask', t(NAME.ask), t(DESCRIPTION.ask), 'ask')}
        {item(
          'auto-approve',
          own === 'auto-approve',
          t(NAME['auto-approve']),
          t(DESCRIPTION['auto-approve']),
          'auto-approve'
        )}
        {item(
          'bypass',
          own === 'bypass',
          t(NAME.bypass),
          t(DESCRIPTION.bypass),
          'bypass',
          true
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
