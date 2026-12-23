import type { TurnMetrics } from '../types'

// A practice can span multiple transport sessions when a teacher changes.
// The timing panel keeps its recent history without imposing its 100-row
// display limit on progress within a single practice.
export interface PracticeLog {
  history: TurnMetrics[]
  current: TurnMetrics[]
  discarded: number
}

export function recentRows(log: PracticeLog) {
  return [...log.history, ...log.current].slice(-100)
}

export function newPractice(previous?: PracticeLog): PracticeLog {
  return { history: previous ? recentRows(previous) : [], current: [], discarded: 0 }
}

export function validVoice(row: TurnMetrics) {
  const { submittedAt, receivedAt, playingAt, stoppedAt } = row
  return row.kind === 'voice' && row.outcome === 'completed' &&
    row.transcribed && row.answered &&
    receivedAt != null && playingAt != null && stoppedAt != null &&
    submittedAt <= receivedAt && receivedAt <= playingAt && playingAt <= stoppedAt &&
    Number.isFinite(stoppedAt)
}

export function practiceStats(log: PracticeLog) {
  const totals = {
    voice: 0, attemptedVoice: 0, text: 0, quick: 0, greeting: 0, dictation: 0,
    replay: 0, invalid: log.discarded, failed: 0, interrupted: 0,
  }
  for (const row of log.current) {
    // Entry types count submissions. Outcomes (failed/interrupted) are a
    // separate dimension. Dictation has no app-recorded WAV or verified ASR.
    switch (row.kind) {
      case 'voice':
        totals.attemptedVoice++
        if (validVoice(row)) totals.voice++
        if (row.outcome === 'ignored') totals.invalid++
        break
      case 'text':
        if (row.quick) totals.quick++
        else totals.text++
        break
      default: totals[row.kind]++
    }
    if (row.outcome === 'failed') totals.failed++
    if (row.outcome === 'interrupted') totals.interrupted++
  }
  return totals
}

// Keep normal typing, IME composition and browser keyboard shortcuts intact.
export function isSendShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey ||
      event.ctrlKey || event.metaKey || event.shiftKey ||
      !(event.code === 'Space' || event.key === ' ')) return false
  const target = event.target as HTMLElement | null
  return !target?.isContentEditable && !target?.closest?.('input,textarea,select,[role="textbox"]')
}
