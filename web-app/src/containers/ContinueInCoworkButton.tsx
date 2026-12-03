import { useState } from 'react'
import { Briefcase } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ConvertToCoworkDialog } from '@/containers/dialogs/ConvertToCoworkDialog'

/** The chat header's "Continue in Cowork" button, with its dialog. */
export function ContinueInCoworkButton({
  threadId,
  className,
}: {
  threadId: string
  className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="outline"
            size="icon-sm"
            className={className}
            aria-label={t('chat:convertToCowork.menu')}
            data-testid="continue-in-cowork"
            onClick={() => setOpen(true)}
          >
            <Briefcase className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t('chat:convertToCowork.menu')}</TooltipContent>
      </Tooltip>
      {open && (
        <ConvertToCoworkDialog threadId={threadId} open={open} onOpenChange={setOpen} />
      )}
    </>
  )
}
