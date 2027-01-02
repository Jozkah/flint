import { useMemo } from 'react'
import { useToolCallRuntime } from '@/hooks/useToolCallRuntime'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { awaitsModel } from '@/lib/agentActivity'
import { runStatus } from '@/lib/runStatus'
import type { CoworkTurn } from '@/types/coworkSession'

const NO_TURNS: CoworkTurn[] = []

/**
 * What a Cowork run is doing, for the status line under its transcript.
 *
 * It goes by the run's own rows, not by those on screen: these end with calls
 * that the record has and the transcript does not, and the last of them read as
 * the call the model had not answered yet.
 */
export function useCoworkRunStatus({
  running,
  liveTurns,
  turns = NO_TURNS,
  thinking,
}: {
  running: boolean
  /** The rows this run has produced. */
  liveTurns: CoworkTurn[]
  /** The session's committed rows, before the run has any of its own. */
  turns?: CoworkTurn[]
  thinking: boolean
}) {
  const { t } = useTranslation()
  const rows = liveTurns.length > 0 ? liveTurns : turns
  // One string, so that the selector is stable.
  const settledCalls = useToolCallRuntime((s) =>
    rows
      .filter((row) => row.status === 'running' && s.timings[row.callId ?? '']?.endedAt)
      .map((row) => row.callId)
      .join('\n')
  )
  const awaitingModel = useMemo(() => awaitsModel(running, rows), [running, rows])
  const runStatusNow = useMemo(() => {
    const settled = new Set(settledCalls.split('\n'))
    return runStatus(running, rows, t, thinking, (callId) => settled.has(callId))
  }, [running, rows, t, thinking, settledCalls])
  return { awaitingModel, runStatusNow }
}
