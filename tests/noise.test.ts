import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SmartVoiceRecorder } from '../src/utils/audioPipeline.ts'

// Deterministic pressure waves only. Exercise the recorder with no DOM key
// events, so these cases also cover typing while another window has focus.
const tau = Math.PI * 2
function type(input: Float32Array, rate: number, starts: number[], gain: number, offset: number) {
  let seed = 3845 + offset
  function hit(at: number, level: number, pitch: number) {
    let filtered = 0
    for (let i = 0; i < 0.09 * rate; i++) {
      const t = i / rate
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      filtered = 0.64 * filtered + 0.36 * (seed / 2 ** 32 - 0.5) * Math.sqrt(12)
      const sin = (hz: number) => Math.sin(tau * hz * pitch * t)
      const ringing = 0.33 * sin(327) + 0.29 * sin(947) + 0.2 * sin(1830)
      input[at + i] += level * (ringing * Math.exp(-t / 0.011) + 0.34 * filtered * Math.exp(-t / 0.003))
    }
  }
  starts.forEach((ms, index) => {
    const at = Math.round(ms * rate / 1000) + offset
    const pitch = 1 + (index % 2) * 0.13
    hit(at, gain, pitch)
    hit(at + Math.round(0.051 * rate), gain * 0.63, pitch * 1.08)
  })
}

function run(input: Float32Array, rate: number, playing = true, reference?: ArrayBuffer) {
  const events: string[] = []
  const submissions: ArrayBuffer[] = []
  let cursor = 0, stoppedAt = -1
  const mic = new SmartVoiceRecorder({
    mode: 'auto_vad', isAvatarSpeaking: () => playing,
    shouldPauseAutoVad: () => false, onLevel() {},
    onBargeIn() {
      events.push('interrupt')
      stoppedAt = cursor + 2048
      playing = false
      mic.resetPlaybackReference()
      mic.notifyAvatarStoppedSpeaking()
    },
    onSpeechStart() { events.push('start') },
    onUtteranceComplete(wav) { submissions.push(wav); events.push('submit') },
  })
  if (reference) mic.addPlaybackReference(reference)
  const frame = new Float32Array(2048)
  for (; cursor < input.length + 1.3 * rate; cursor += frame.length) {
    frame.fill(0)
    frame.set(input.subarray(cursor, cursor + frame.length))
    mic['processFrame'](frame, rate)
  }
  return { events, submissions, stoppedAt }
}

for (const rate of [44100, 48000, 96000]) {
  test('two key presses and releases cannot interrupt at ' + rate + ' Hz', () => {
    for (const spacing of [80, 130, 190]) {
      for (const offset of [0, 512, 1024, 1536]) {
        const input = new Float32Array(rate)
        type(input, rate, [300, 300 + spacing], 0.23, offset)
        assert.deepEqual(run(input, rate).events, [], 'spacing ' + spacing + ', offset ' + offset)
      }
    }
  })

  test('typing a short word must not stop playback or start idle recording at ' + rate + ' Hz', () => {
    const input = new Float32Array(2 * rate)
    type(input, rate, [310, 446, 582, 718, 854, 990], 0.19, 0)
    assert.deepEqual(run(input, rate).events, [])
    assert.deepEqual(run(input, rate, false).events, [])
  })

  test('typing followed by a voiced onset still interrupts and submits once at ' + rate + ' Hz', () => {
    const input = new Float32Array(rate)
    type(input, rate, [120, 250], 0.19, 320)
    const onset = Math.round(rate * 0.4)
    for (let i = onset; i < rate; i++) {
      const phase = tau * (i - onset) * 172 / rate
      input[i] += 0.036 * Math.sin(phase) + 0.019 * Math.sin(4 * phase) + 0.014 * Math.sin(7 * phase)
    }
    const { events, stoppedAt, submissions } = run(input, rate)
    assert.deepEqual(events, ['interrupt', 'start', 'submit'])
    assert.ok(stoppedAt > onset && stoppedAt - onset <= 0.5 * rate)
    assert.equal(submissions.length, 1)
  })
}

test('repeated clicks mixed with correlated speaker bleed do not count as two voices', () => {
  const rate = 48000
  const input = new Float32Array(2 * rate)
  const reference = new Int16Array(rate)
  for (let i = 0; i < reference.length; i++) {
    const t = i / 24000
    const phase = tau * (130 * t + 34 * t * t)
    reference[i] = 4000 * Math.sin(phase) + 2400 * Math.sin(5 * phase) + 1200 * Math.sin(8 * phase)
  }
  for (let i = 1802; i < input.length; i++) input[i] = 0.18 * reference[Math.floor((i - 1802) / 2)] / 32768
  type(input, rate, [560, 698, 831, 970], 0.21, 623)
  assert.deepEqual(run(input, rate, true, reference.buffer).events, [])
})

test('ongoing low rumble and notification tones do not start an utterance', () => {
  for (const hz of [100, 1050]) {
    const input = Float32Array.from({ length: 48000 }, (_, i) => 0.04 * Math.sin(tau * hz * i / 48000))
    assert.deepEqual(run(input, 48000).events, [])
    assert.deepEqual(run(input, 48000, false).events, [])
  }
})
