import type { TurnMetrics } from '../types'

export const ms = (value?: number) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  ? Math.round(value) + ' ms' : '—'

export function withPlayback(row: TurnMetrics, at: number): TurnMetrics {
  if (row.outcome !== 'pending' || row.playingAt != null || row.receivedAt == null || at < row.receivedAt) return row
  const delta = (start?: number) => start != null && at >= start ? Math.round(at - start) : undefined
  return {
    ...row, playingAt: at,
    submitToPlayMs: row.kind === 'voice' ? delta(row.submittedAt) : undefined,
    voiceToPlayMs: row.kind === 'voice' ? delta(row.lastVoiceAt) : undefined,
  }
}

export function serverFields(packet: Partial<TurnMetrics>) {
  const { asrMs, llmFirstTokenMs, llmFirstSentenceMs, ttsFirstChunkMs, totalServerMs, asrModel,
    llmModel, ttsModel, ttsEngine, fallback, cached, attempts, serverMarks,
    preferredModels, attemptedModels, succeededModels } = packet
  return { asrMs, llmFirstTokenMs, llmFirstSentenceMs, ttsFirstChunkMs, totalServerMs, asrModel,
    llmModel, ttsModel, ttsEngine, fallback, cached, attempts, serverMarks,
    preferredModels, attemptedModels, succeededModels }
}

export function summarize(rows: TurnMetrics[]) {
  const voice = rows.filter(r => r.kind === 'voice')
  const durations = voice.filter(r => r.outcome === 'completed' && !r.capped && r.submitToPlayMs != null)
    .map(r => r.submitToPlayMs!).sort((a, b) => a - b)
  const count = durations.length
  return {
    count, failures: voice.filter(r => r.outcome === 'failed').length,
    fastest: durations[0], slowest: durations.at(-1),
    median: count ? (durations[Math.floor((count - 1) / 2)] + durations[Math.floor(count / 2)]) / 2 : undefined,
  }
}
