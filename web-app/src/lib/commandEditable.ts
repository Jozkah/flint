import { NULL_DEVICE_RETRY_REASON } from '@/lib/nullDeviceRetryReason'
import { writtenInput } from '@/lib/shellTexts'

/**
 * Whether a pending request may have its command rewritten. The prompt that
 * offers a failed command outside the sandbox runs the stored original, so an
 * edit made there would be ignored and the unedited command would run
 * unconfined: that prompt has no edit. Neither has a call that sends text to a
 * running job: the text would go out as it was, whatever the edit says.
 */
export function commandEditable(entry: {
  toolName: string
  input?: unknown
  taskContext?: string
  conversationProgram?: string
}): boolean {
  return (
    entry.toolName === 'bash' &&
    entry.conversationProgram === undefined &&
    writtenInput(entry.input) === undefined &&
    entry.taskContext !== NULL_DEVICE_RETRY_REASON
  )
}
