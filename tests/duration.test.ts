import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SmartVoiceRecorder, type VadMicOptions } from '../src/utils/audioPipeline.ts'

const scenes = [
  { id: 'interview', pause: 1200, limit: 45 },
  { id: 'daily_talk', pause: 1100, limit: 20 },
  { id: 'biz_pitch', pause: 1100, limit: 30 },
]
const block = 2048

// Deterministic audio clock. Processing a 45 second signal must not require 45 seconds of wall time.
function setup(rate: number, mode: VadMicOptions['mode'], id = 'interview') {
  const state = { id, paused: false, started: 0, samples: 0, lastVoice: undefined as number | undefined }
  const warnings: { seconds: number; samples: number }[] = []
  const results: { samples: number; wav: ArrayBuffer; reason: string }[] = []
  const mic = new SmartVoiceRecorder({
    mode,
    getScenarioId: () => state.id,
    isAvatarSpeaking: () => false,
    shouldPauseAutoVad: () => state.paused,
    onBargeIn: () => assert.fail('not playing'),
    onSpeechStart() { state.started++; state.lastVoice = undefined },
    onLastVoice(at) {
      assert.ok(state.started > 0, 'last voice was reported before capture started')
      if (state.lastVoice !== undefined) assert.ok(at >= state.lastVoice)
      state.lastVoice = at
    },
    onLevel() {},
    onLimitWarning: seconds => warnings.push({ seconds, samples: state.samples }),
    onUtteranceComplete: (wav, reason) => results.push({ samples: state.samples, wav, reason }),
  })
  const voice = Float32Array.from({ length: block }, (_, i) => i % 128 < 64 ? 0.046 : -0.046)
  const quiet = new Float32Array(block)
  function feed(input: Float32Array, count = 1) {
    for (let i = 0; i < count; i++) {
      state.samples += input.length
      mic['processFrame'](input, rate)
    }
  }
  return { mic, state, feed, voice, quiet, warnings, results }
}

for (const rate of [16000, 32000, 44100, 48000, 96000]) {
  for (const { id, pause, limit } of scenes) {
    test(id + ' waits for the actual silence duration at ' + rate + ' Hz', () => {
      const { feed, voice, quiet, state, results } = setup(rate, 'auto_vad', id)
      const before = performance.now()
      feed(voice, 18)
      const after = performance.now()
      assert.ok(state.lastVoice !== undefined && state.lastVoice >= before && state.lastVoice <= after)
      const voiceAt = state.lastVoice
      const blocks = Math.ceil(pause * rate / (1000 * block))
      feed(quiet, blocks - 1)
      assert.equal(results.length, 0, 'ended before the chosen pause')
      feed(quiet)
      assert.equal(results.length, 1)
      assert.equal(results[0].reason, 'silence')
      assert.equal(state.lastVoice, voiceAt, 'silence changed the last voice time')
    })

    for (const mode of ['manual', 'auto_vad'] as const) {
      test([id, mode, rate, 'warns once per second, then submits once at the limit'].join(' '), () => {
        const { mic, feed, state, voice, quiet, results, warnings } = setup(rate, mode, id)
        feed(quiet, 32)
        if (mode === 'manual') mic.startManualCapture()
        const levelStart = state.samples
        const blocks = Math.ceil(limit * rate / block)
        feed(voice, blocks - 1)
        assert.equal(results.length, 0)
        feed(voice)
        assert.equal(results.length, 1)
        assert.equal(results[0].reason, 'limit')
        const elapsed = results[0].samples - levelStart
        assert.ok(elapsed >= limit * rate && elapsed < limit * rate + block, 'cap must ignore pre-roll')
        assert.deepEqual(warnings.map(w => w.seconds), [5, 4, 3, 2, 1])
        for (const { seconds, samples } of warnings) {
          const delaySamples = samples - levelStart - (limit - seconds) * rate
          assert.ok(delaySamples >= 0 && delaySamples < block)
        }
        const pcm = new Int16Array(results[0].wav, 44)
        const onset = pcm.findIndex(value => value !== 0)
        // A 44.1 kHz recording should not drift due to rounding every callback independently.
        assert.ok(onset >= 0 && Math.abs(pcm.length - onset - elapsed * 12000 / rate) <= 1)
        assert.equal(mic.flushCurrentUtterance(), false)
        assert.equal(mic.finishManualCapture(), null)
        feed(quiet, 64)
        assert.equal(results.length, 1)
      })
    }
  }

  test('30 s business speech starting mid-buffer retains the final syllable at ' + rate + ' Hz', () => {
    const { feed, voice, results } = setup(rate, 'auto_vad', 'biz_pitch')
    const offset = 880
    const first = voice.slice()
    first.fill(0, 0, offset)
    feed(first)
    const total = 30 * rate + offset
    feed(voice, Math.floor(total / block) - 1)
    const last = voice.slice()
    last.fill(0.075, 0, total % block)
    last.fill(0, total % block)
    feed(last)
    assert.equal(results.length, 1)
    const samples = new Int16Array(results[0].wav, 44)
    assert.equal(results[0].reason, 'limit')
    assert.ok(samples.indexOf(Math.trunc(0.075 * 32767)) >= 0)
    const firstActive = samples.findIndex(x => x !== 0)
    const finalActive = samples.lastIndexOf(Math.trunc(0.075 * 32767))
    assert.ok(finalActive - firstActive + 1 >= 30 * 12000 - 2)
  })
}

for (const seconds of [3, 8, 15, 30]) {
  for (const mode of ['auto_vad', 'manual'] as const) {
    test('interview ' + mode + ' preserves ' + seconds + ' seconds and both learner pauses', () => {
      const { mic, feed, voice, quiet, results, state } = setup(48000, mode)
      if (mode === 'manual') mic.startManualCapture()
      const duration = seconds * 48000
      const input = Float32Array.from({ length: duration }, (_, i) => voice[i % block])
      input.fill(0, 14400, 14400 + 28800)
      input.fill(0, 60000, 60000 + 48000)
      for (let i = 0; i < input.length; i += block) feed(input.subarray(i, i + block))
      assert.equal(results.length, 0)
      assert.equal(state.started, 1)
      const lastVoice = state.lastVoice
      feed(quiet, 30)
      if (mode === 'manual') assert.equal(results.length, 0)
      const wav = mode === 'manual' ? mic.finishManualCapture() : results[0].wav
      assert.ok(wav)
      const captured = new Int16Array(wav, 44)
      assert.ok(captured.length >= seconds * 12000)
      assert.notEqual(captured[seconds * 12000 - 1], 0)
      assert.ok(lastVoice !== undefined)
      assert.equal(state.lastVoice, lastVoice, 'finish must keep the last detected voice timestamp')
    })
  }
}

test('scenario is snapshotted at onset and refreshed on the next capture', () => {
  const { feed, voice, quiet, state, results } = setup(48000, 'auto_vad')
  feed(voice, 8)
  state.id = 'daily_talk'
  feed(quiet, 26)
  assert.equal(results.length, 0)
  feed(quiet, 3)
  assert.equal(results.length, 1)
  feed(voice, 8)
  feed(quiet, 26)
  assert.equal(results.length, 2)
})

test('confirmed first frame reports local last voice time even before any progress callback', () => {
  const { feed, voice, state } = setup(48000, 'auto_vad')
  feed(voice, 2)
  assert.equal(state.lastVoice, undefined)
  const before = performance.now()
  feed(voice)
  assert.ok(Number(state.lastVoice) >= before && Number(state.lastVoice) <= performance.now())
})

test('automatic and manual send-now bypass silence, exactly once', () => {
  for (const mode of ['manual', 'auto_vad'] as const) {
    const { feed, mic, voice, quiet, results } = setup(48000, mode)
    if (mode === 'manual') mic.startManualCapture()
    feed(voice, 12)
    assert.ok(mic.flushCurrentUtterance())
    assert.equal(mic.flushCurrentUtterance(), false)
    feed(quiet, 40)
    assert.equal(results.length, 1)
    assert.equal(results[0].reason, 'flush')
  }
})
