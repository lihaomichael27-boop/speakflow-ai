import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TurnMetrics } from '../src/types.js'
import { SmartVoiceRecorder } from '../src/utils/audioPipeline.js'
import { isSendShortcut, newPractice, practiceStats, recentRows } from '../src/utils/practice.js'

let sequence = 0
function turn(patch: Partial<TurnMetrics> = {}): TurnMetrics {
  return {
    turnId: String(++sequence), sessionId: 'session-a', teacher: 'A', scenario: 'interview',
    kind: 'voice', outcome: 'completed', transcribed: true, answered: true,
    submittedAt: 0, receivedAt: 100, playingAt: 130, stoppedAt: 180, ...patch,
  }
}

test('voice progress needs accepted ASR, reply, real audio and natural playback completion', () => {
  const log = newPractice()
  const missing: Partial<TurnMetrics>[] = [
    { transcribed: undefined }, { answered: false }, { receivedAt: undefined },
    { playingAt: undefined }, { stoppedAt: undefined }, { stoppedAt: 129 },
    { playingAt: 92 }, { stoppedAt: Infinity }, { receivedAt: NaN },
    { outcome: 'pending' }, { outcome: 'failed' }, { outcome: 'interrupted' },
    { outcome: 'ignored' },
  ]
  for (const patch of missing) {
    log.current = [turn({ ...patch, llmFirstTokenMs: 10, ttsFirstChunkMs: 75, totalServerMs: 120 })]
    assert.equal(practiceStats(log).voice, 0)
  }
  // Missing optional latency measurements do not invalidate direct playback evidence.
  log.current = [turn(), turn({ capped: true }), turn({ fallback: true }), turn({ sessionId: 'session-b' })]
  assert.equal(practiceStats(log).voice, 4)
})

test('three shortcuts, dictation, a greeting, typed text and replay never advance the voice goal', () => {
  const log = newPractice()
  log.current = [
    ...Array.from({ length: 3 }, () => turn({ kind: 'text', quick: true })),
    turn({ kind: 'dictation' }), turn({ kind: 'text' }), turn({ kind: 'greeting' }),
    turn({ kind: 'voice', outcome: 'failed' }), turn({ kind: 'replay' }),
  ]
  assert.deepEqual(practiceStats(log), {
    voice: 0, attemptedVoice: 1, text: 1, quick: 3, dictation: 1, greeting: 1,
    replay: 1, failed: 1, invalid: 0, interrupted: 0,
  })
})

test('local discards and server noise are counted without inventing an upload or counting twice', () => {
  const log = newPractice()
  log.discarded = 2
  log.current = [
    turn({ outcome: 'ignored' }), turn({ outcome: 'failed' }), turn({ outcome: 'interrupted' }),
    turn({ kind: 'greeting', outcome: 'interrupted' }), turn({ kind: 'text', outcome: 'failed' }),
  ]
  assert.deepEqual(practiceStats(log), {
    voice: 0, attemptedVoice: 3, invalid: 3, failed: 2, interrupted: 2,
    text: 1, quick: 0, greeting: 1, dictation: 0, replay: 0,
  })
  assert.equal(recentRows(log).length, 5)
})

test('three consecutive practices reset progress but retain the newest 100 timing rows', () => {
  let log = newPractice()
  for (let i = 0; i < 3; i++) {
    assert.equal(practiceStats(log).voice, 0)
    assert.equal(practiceStats(log).invalid, 0)
    log.current = Array.from({ length: 106 }, () => turn({ sessionId: String(i) }))
    log.discarded = 2
    assert.equal(practiceStats(log).voice, 106)
    const last = log.current.at(-1)
    log = newPractice(log)
    assert.equal(recentRows(log).length, 100)
    assert.equal(recentRows(log).at(-1), last)
    assert.equal(log.current.length, 0)
  }
})

test('Space shortcut protects typing, composition, controls, modifier chords and held keys', () => {
  const pressed = (extra: object) => isSendShortcut({ code: 'Space', ...extra } as KeyboardEvent)
  assert.equal(pressed({}), true)
  assert.equal(pressed({ code: '', key: ' ' }), true)
  for (const extra of [
    { code: 'Enter' }, { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true },
    { repeat: true }, { defaultPrevented: true }, { isComposing: true },
    { target: { isContentEditable: true } }, { target: { closest: () => ({}) } },
  ]) assert.equal(pressed(extra), false)
})

test('manual capture never sends on a pause, resets on a short tap, and can start immediately again', async () => {
  let autoSent = 0
  const recorder = new SmartVoiceRecorder({
    mode: 'manual', isAvatarSpeaking: () => false, shouldPauseAutoVad: () => false,
    onLevel() {}, onBargeIn() {}, onSpeechStart() {}, onUtteranceComplete() { autoSent++ },
  })
  const frames = recorder as unknown as { processFrame(pcm: Float32Array, sampleRate: number): void }
  const silence = new Float32Array(1200)
  recorder.startManualCapture()
  frames.processFrame(silence, 12000)
  assert.equal(recorder.finishManualCapture(), null)
  assert.equal(recorder.isCapturing, false)
  for (let i = 0; i < 3; i++) {
    recorder.startManualCapture()
    for (let j = 0; j < 25; j++) frames.processFrame(silence, 12000)
    assert.equal(autoSent, 0)
    assert.equal(recorder.isCapturing, true)
    assert.equal(recorder.finishManualCapture()?.byteLength, 44 + 1200 * 25 * 2)
    assert.equal(recorder.isCapturing, false)
    assert.equal(recorder.finishManualCapture(), null)
  }
  recorder.startManualCapture()
  await recorder.close()
  assert.equal(recorder.isCapturing, false)
})

test('repeated teardown detaches capture callbacks, tracks and context despite an already detached node', async () => {
  const recorder = new SmartVoiceRecorder({
    mode: 'auto_vad', isAvatarSpeaking: () => false, shouldPauseAutoVad: () => false,
    onLevel() {}, onBargeIn() {}, onSpeechStart() {}, onUtteranceComplete() {},
  })
  const calls: string[] = []
  const processor = { onaudioprocess: () => {}, disconnect: () => { throw new Error('detached') } }
  Object.assign(recorder, {
    processor,
    source: { disconnect: () => calls.push('source') },
    stream: { getTracks: () => [{ stop: () => calls.push('mic') }] },
    context: { state: 'running', close: async () => { calls.push('context') } },
  })
  await Promise.all([recorder.close(), recorder.close(), recorder.close()])
  assert.equal(processor.onaudioprocess, null)
  assert.deepEqual(calls, ['source', 'mic', 'context'])
})
