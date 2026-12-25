import type { ApprovalRespondParams, RemoteApproval } from '@/lib/remote/protocol'
import { respondApproval } from '../state/app'

/** Answers an approval from this phone; the computer decides whether it may. */
export function respond(
  a: Pick<RemoteApproval, 'requestId' | 'threadId'>,
  decision: 'allow' | 'deny',
  scope: NonNullable<ApprovalRespondParams['scope']> = 'once',
  label?: string,
  choice?: string
) {
  return respondApproval(a, decision, scope, label, choice)
}

/** Whether a plain yes would miss something its card says: a choice, a secret
 * in the write, or that nothing can be allowed from here. */
export const needsCard = (a: RemoteApproval): boolean => a.scopes.length === 0 || Boolean(a.choice || a.allowLabel)
