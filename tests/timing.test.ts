// All times below are deterministic event offsets, not benchmark results.
// Deliberately use unrelated clock origins for the server and browser.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TurnTiming } from '../server/turnTiming.js'
import { ms, serverFields, summarize, withPlayback } from '../src/utils/timing.js'
import type { TurnMetrics } from '../src/types.js'

function row(fields: Partial<TurnMetrics> = {}): TurnMetrics {
  return {
    turnId: 'current', sessionId: 's', teacher: 'Clara', scenario: 'interview',
    kind: 'voice', outcome: 'pending', lastVoiceAt: 130, submittedAt: 200, ...fields,
  }
}

test('zero is measured data, missing and invalid durations are not', () => {
  assert.equal(ms(0), '0 ms')
  assert.equal(ms(11.75), '12 ms')
  for (const missing of [undefined, NaN, Infinity, -1]) assert.equal(ms(missing), '—')
  const timer = new TurnTiming(50, () => 50)
  assert.equal(timer.report().asrMs, undefined)
  timer.mark('asrStarted')
  timer.mark('asrResult')
  assert.equal(timer.report().asrMs, 0)
  assert.equal(timer.report().totalServerMs, undefined)
  const played = withPlayback(row({ receivedAt: 200 }), 200)
  assert.equal(played.submitToPlayMs, 0)
})

test('server retry cost is included once, and duplicate milestones cannot shift the first event', () => {
  let now = 90_000
  const timer = new TurnTiming(now, () => now)
  timer.attempt({ stage: 'llm', model: 'one', status: 'start', fallback: false })
  now += 31
  timer.attempt({ stage: 'llm', model: 'one', status: 'failed', fallback: false, reason: 'network' })
  const early = timer.report()
  timer.attempt({ stage: 'llm', model: 'two', status: 'start', fallback: true })
  now += 4
  timer.mark('llmFirstToken')
  now += 12
  timer.mark('llmFirstToken')
  timer.mark('llmFirstSentence')
  assert.equal(timer.report().llmModel, undefined)
  timer.attempt({ stage: 'llm', model: 'two', status: 'success', fallback: true })
  timer.attempt({ stage: 'tts', model: 'voice', status: 'start', fallback: false }, 0)
  now += 18
  timer.mark('ttsFirstPcm')
  now += 2
  timer.mark('firstAudioSent')
  const report = timer.report()
  assert.equal(report.llmModel, 'two')
  assert.equal(report.fallback, true)
  assert.equal(report.llmFirstTokenMs, 35)
  assert.equal(report.llmFirstSentenceMs, 47)
  assert.equal(report.ttsFirstChunkMs, 18)
  assert.equal(report.totalServerMs, 67)
  assert.equal(report.asrMs, undefined)
  assert.equal(early.attempts.length, 2)
  assert.equal(early.llmModel, undefined)
  assert.deepEqual(early.attemptedModels.llm, ['one'])
  assert.deepEqual(early.succeededModels, {})
  assert.deepEqual(report.attemptedModels.llm, ['one', 'two'])
  assert.deepEqual(report.succeededModels, { llm: 'two' })
  assert.equal(early.serverMarks.llmFirstToken, undefined)
  assert.equal(early.fallback, false)
})

test('single-pass response timing starts after HEARD even when the request started earlier', () => {
  let now = 1000
  const timer = new TurnTiming(now, () => now)
  timer.mark('asrStarted')
  timer.mark('llmStarted')
  now += 401
  timer.mark('asrResult')
  timer.mark('llmFirstToken')
  now += 3
  timer.mark('llmFirstSentence')
  const report = timer.report()
  assert.equal(report.asrMs, 401)
  assert.equal(report.llmFirstTokenMs, 0)
  assert.equal(report.llmFirstSentenceMs, 3)
})

test('skipped models are not attempts and partial audio is not a successful synthesis', () => {
  const timer = new TurnTiming(0, () => 1)
  timer.attempt({ stage: 'asr', model: 'disabled', status: 'skipped', fallback: false })
  timer.attempt({ stage: 'asr', model: 'active', status: 'start', fallback: false })
  assert.equal(timer.report().asrModel, undefined)
  timer.attempt({ stage: 'asr', model: 'active', status: 'success', fallback: false })
  timer.ttsEngine = 'engine:voice'
  timer.attempt({ stage: 'tts', model: 'engine', status: 'start', fallback: false }, 0)
  timer.attempt({ stage: 'tts', model: 'engine', status: 'start', fallback: false }, 1)
  timer.attempt({ stage: 'tts', model: 'engine', status: 'success', fallback: false }, 0)
  timer.attempt({ stage: 'tts', model: 'engine', status: 'failed', fallback: false, reason: 'network' }, 1)
  const report = timer.report()
  assert.equal(report.asrModel, 'active')
  assert.equal(report.ttsEngine, 'engine:voice')
  assert.equal(report.ttsModel, undefined)
  assert.deepEqual(report.attemptedModels, { asr: ['active'], llm: [], tts: ['engine'] })
  assert.deepEqual(report.succeededModels, { asr: 'active' })
  assert.equal(report.attempts.filter(e => e.stage === 'tts' && e.status === 'start').length, 2)
})

test('server metrics can merge before text without rewriting browser identifiers or playback clocks', () => {
  const early = serverFields({
    turnId: 'wrong', sessionId: 'wrong', outcome: 'failed', submittedAt: 90_000,
    serverMarks: { firstAudioSent: 67 }, totalServerMs: 67, asrMs: 23,
  })
  const merged = { ...row(), ...early }
  assert.equal(merged.turnId, 'current')
  assert.equal(merged.sessionId, 's')
  assert.equal(merged.outcome, 'pending')
  assert.equal(merged.submittedAt, 200)
  assert.equal(merged.asrMs, 23)
  assert.equal(withPlayback(merged, 315), merged)
  const received = { ...merged, receivedAt: 305 }
  assert.equal(withPlayback(received, 304), received)
  const played = withPlayback(received, 315)
  assert.equal(played.submitToPlayMs, 115)
  assert.equal(played.voiceToPlayMs, 185)
  assert.equal(played.totalServerMs, 67)
  assert.equal(withPlayback(played, 900), played)
})

test('a cached greeting, nonvoice input and terminal rows cannot create voice latency samples', () => {
  const timer = new TurnTiming(1000, () => 1000)
  timer.cached = true
  timer.mark('ttsStarted')
  timer.mark('ttsFirstPcm')
  assert.equal(timer.report().ttsFirstChunkMs, undefined)
  for (const kind of ['text', 'dictation', 'greeting', 'replay'] as const) {
    const played = withPlayback(row({ kind, receivedAt: 250 }), 300)
    assert.equal(played.submitToPlayMs, undefined)
    assert.equal(played.voiceToPlayMs, undefined)
  }
  for (const outcome of ['failed', 'interrupted', 'completed', 'ignored'] as const) {
    const finished = row({ outcome, receivedAt: 250 })
    assert.equal(withPlayback(finished, 300), finished)
  }
})

test('the distribution uses only completed uncapped voice turns, with failures counted separately', () => {
  const excluded = [
    row({ outcome: 'failed', submitToPlayMs: 99 }),
    row({ outcome: 'failed', kind: 'text' }),
    row({ outcome: 'interrupted', submitToPlayMs: 1000 }),
    row({ outcome: 'completed', kind: 'greeting', cached: true, submitToPlayMs: 1 }),
    row({ outcome: 'completed', capped: true, submitToPlayMs: 5000 }),
    row({ outcome: 'completed' }),
    row({ submitToPlayMs: 5 }),
  ]
  assert.deepEqual(summarize(excluded), {
    count: 0, failures: 1, fastest: undefined, slowest: undefined, median: undefined,
  })
  const complete = [34, 12, 0, 55].map(submitToPlayMs => row({ outcome: 'completed', submitToPlayMs }))
  assert.deepEqual(summarize([...excluded, ...complete]), {
    count: 4, failures: 1, fastest: 0, slowest: 55, median: 23,
  })
  assert.equal(summarize(complete.slice(0, 3)).median, 12)
})
