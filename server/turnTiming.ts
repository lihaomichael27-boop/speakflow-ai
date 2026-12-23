import { getModelSummary } from './models.js'

// All offsets below are relative to server receipt, never a browser timestamp.
type Stage = 'asr' | 'llm' | 'tts'
type Attempt = {
  stage: Stage
  model: string
  status: 'start' | 'success' | 'failed' | 'skipped'
  reason?: string
  fallback: boolean
}
export type ProviderEvent = Attempt & { atMs: number; sentence?: number }
type Mark = 'asrStarted' | 'asrResult' | 'llmStarted' | 'llmFirstToken' | 'llmFirstSentence'
  | 'ttsStarted' | 'ttsFirstPcm' | 'firstAudioSent' | 'serverEnded'

export class TurnTiming {
  private marks: Partial<Record<Mark, number>> = {}
  private attempts: ProviderEvent[] = []
  private preferred = getModelSummary().preferredModels
  private attempted: Record<Stage, string[]> = { asr: [], llm: [], tts: [] }
  private succeeded: Partial<Record<Stage, string>> = {}
  private pendingSentences = new Set<number>()
  private fallback = false
  ttsEngine?: string
  cached = false

  constructor(private started: number, private now = () => performance.now()) {}

  mark(name: Mark) {
    this.marks[name] ??= this.now() - this.started
  }

  attempt(event: Attempt, sentence?: number) {
    const { stage, model, status, fallback, reason } = event
    const atMs = this.now() - this.started
    this.attempts.push({ stage, model, status, fallback, reason, atMs, sentence })
    if (status === 'start') {
      if (stage === 'asr') this.mark('asrStarted')
      if (stage === 'llm') this.mark('llmStarted')
      if (stage === 'tts' && !sentence) this.mark('ttsStarted')
      if (fallback) this.fallback = true
      if (!this.attempted[stage].includes(model)) this.attempted[stage].push(model)
      if (stage === 'tts') this.pendingSentences.add(sentence ?? 0)
      delete this.succeeded[stage]
    }
    if (status === 'success') {
      // A single successful sentence does not make a later broken reply complete.
      if (stage === 'tts') this.pendingSentences.delete(sentence ?? 0)
      if (stage !== 'tts' || !this.pendingSentences.size) this.succeeded[stage] = model
    }
  }

  report() {
    const m = this.marks
    // For a single audio request the transcription and reply share a request
    // start. Count reply latency from the transcript, not from upload twice.
    const replyStart = m.llmStarted == null ? undefined : Math.max(m.llmStarted, m.asrResult ?? m.llmStarted)
    const delta = (end?: number, start?: number) =>
      start != null && end != null && end >= start ? Math.round(end - start) : undefined
    return {
      serverMarks: { ...m }, attempts: this.attempts.slice(), fallback: this.fallback,
      preferredModels: { ...this.preferred },
      attemptedModels: { asr: [...this.attempted.asr], llm: [...this.attempted.llm], tts: [...this.attempted.tts] },
      succeededModels: { ...this.succeeded },
      cached: this.cached, asrModel: this.succeeded.asr, llmModel: this.succeeded.llm,
      ttsModel: this.succeeded.tts, ttsEngine: this.ttsEngine,
      asrMs: delta(m.asrResult, m.asrStarted),
      llmFirstTokenMs: delta(m.llmFirstToken, replyStart),
      llmFirstSentenceMs: delta(m.llmFirstSentence, replyStart),
      ttsFirstChunkMs: this.cached ? undefined : delta(m.ttsFirstPcm, m.ttsStarted),
      totalServerMs: m.firstAudioSent == null ? undefined : Math.round(m.firstAudioSent),
    }
  }
}
