import { Info, MessageSquare, MoreHorizontal, PanelRight } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { HeaderMenuItems } from '@/components/shell/TopHeader'
import type { CoworkPhoneView } from '@/hooks/cowork/useCoworkLayout'
import { useTranslation } from '@/i18n/react-i18next-compat'

const VIEWS = [
  { view: 'content', icon: MessageSquare },
  { view: 'output', icon: PanelRight },
  { view: 'details', icon: Info },
] as const

/**
 * The one menu of Cowork's header on a phone: the session's other views, then
 * what every page's menu ends with.
 */
export function CoworkPhoneMenu({
  view,
  onView,
}: {
  view: CoworkPhoneView
  onView: (view: CoworkPhoneView) => void
}) {
  const { t } = useTranslation()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-11 rounded-full bg-secondary text-foreground shadow-[inset_0_0_0_0.8px_var(--border)]"
          aria-label={t('common:more')}
          data-testid="cowork-phone-menu"
        >
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {VIEWS.filter((v) => v.view !== view).map(({ view: next, icon: Icon }) => (
          <DropdownMenuItem
            key={next}
            data-testid={`cowork-view-${next}`}
            onSelect={() => onView(next)}
          >
            <Icon className="size-4" />
            <span>{t(`common:coworkLayout.${next}`)}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <HeaderMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
