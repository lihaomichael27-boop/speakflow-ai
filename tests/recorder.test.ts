import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { SmartVoiceRecorder, type VadMicOptions } from '../src/utils/audioPipeline.ts'

// Exercise the real recorder through the Web Audio callback. No browser, microphone or service calls.
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
const originalContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
afterEach(() => {
  for (const [key, initial] of [['navigator', originalNavigator], ['AudioContext', originalContext]] as const) {
    if (initial) Object.defineProperty(globalThis, key, initial)
    else Reflect.deleteProperty(globalThis, key)
  }
})

function mockAudio(sampleRate = 48000, aec = true) {
  let stopCount = 0
  let closeCount = 0
  let openCount = 0
  const track = {
    stop() { stopCount++ },
    getSettings: () => ({ echoCancellation: aec, noiseSuppression: true, autoGainControl: true, deviceId: 'private' }),
  }
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  const mediaDevices = {
    async getUserMedia() {
      openCount++
      return stream
    },
  }
  const processor = {
    connect() {},
    disconnect() {},
    onaudioprocess: null as ((e: AudioProcessingEvent) => void) | null,
  }
  class Context {
    sampleRate = sampleRate
    state = 'running'
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createScriptProcessor() { return processor }
    async close() { closeCount++ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices }, configurable: true })
  Object.defineProperty(globalThis, 'AudioContext', { value: Context, configurable: true })

  function feed(rms: number, count = 1, callback = processor.onaudioprocess) {
    const frame = Float32Array.from({ length: 2048 }, (_, i) => i % 128 < 64 ? rms : -rms)
    for (let i = 0; i < count; i++) {
      callback?.({
        inputBuffer: { getChannelData: () => frame },
        outputBuffer: { getChannelData: () => new Float32Array(2048) },
      } as unknown as AudioProcessingEvent)
    }
  }
  return { feed, stream, processor, mediaDevices, counts: () => ({ openCount, stopCount, closeCount }) }
}

function setup(rate = 48000, mode: VadMicOptions['mode'] = 'auto_vad', aec = true, scenario = 'interview') {
  const audio = mockAudio(rate, aec)
  const events: string[] = []
  const diagnostics: Record<string, number | string | boolean>[] = []
  const submitted: ArrayBuffer[] = []
  const state = { speaking: true, paused: false }
  const recorder: SmartVoiceRecorder = new SmartVoiceRecorder({
    mode,
    getScenarioId: () => scenario,
    isAvatarSpeaking: () => state.speaking,
    shouldPauseAutoVad: () => state.paused,
    onLevel: () => {},
    onBargeIn: () => {
      events.push('interrupt')
      state.speaking = false
      // Reproduce the synchronous playing → idle transition of AvatarKit 1.3.14.
      recorder.notifyAvatarStoppedSpeaking()
    },
    onSpeechStart: () => events.push('start'),
    onSpeechDiscarded: () => events.push('discarded'),
    onUtteranceComplete: wav => {
      events.push('submit')
      submitted.push(wav)
    },
    onDiagnostic: sample => diagnostics.push(sample),
  })
  return { ...audio, recorder, state, submitted, events, diagnostics }
}

function pcm(wav: ArrayBuffer) {
  const header = new DataView(wav)
  assert.equal(header.getUint32(24, true), 12000)
  assert.equal(header.getUint16(22, true), 1)
  assert.equal(header.getUint16(34, true), 16)
  assert.equal(header.getUint32(40, true), wav.byteLength - 44)
  return new Int16Array(wav, 44)
}

for (const rate of [44100, 48000, 96000]) {
  test('preserves quiet first syllable through synchronous idle at ' + rate + ' Hz', async () => {
    const { feed, recorder, state, submitted, events, diagnostics } = setup(rate)
    await recorder.open()
    state.paused = true // Stale "thinking" must not suppress a playing avatar.
    feed(0, 40)
    feed(0.009, 3) // distinguishable sub-threshold onset
    const frames = Math.ceil(120 * rate / 2048000)
    feed(0.028, frames - 1)
    assert.deepEqual(events, [])
    feed(0.028)
    assert.deepEqual(events, ['interrupt', 'start'])
    recorder.notifyAvatarStoppedSpeaking()
    feed(0.035, 6)
    feed(0, Math.ceil(1200 * rate / 2048000))
    assert.deepEqual(events, ['interrupt', 'start', 'submit'])
    const samples = pcm(submitted[0])
    const start = samples.findIndex(value => value !== 0)
    assert.ok(start >= 0)
    assert.equal(samples[start], Math.trunc(0.009 * 32767))
    const lead = Math.round(43 * 2048 * 12000 / rate) - Math.round(40 * 2048 * 12000 / rate)
    assert.equal(samples[start + lead], Math.trunc(0.028 * 32767))
    const confirmed = diagnostics.find(row => row.event === 'barge_in')
    assert.ok(confirmed && Number(confirmed.candidateMs) >= 120 && Number(confirmed.candidateMs) <= 200)
    await recorder.close()
  })
}

test('an utterance straddling the natural end retains its onset without cancelling a finished turn', async () => {
  const { feed, recorder, state, events, submitted } = setup()
  await recorder.open()
  feed(0.031, 2)
  state.speaking = false
  recorder.notifyAvatarStoppedSpeaking()
  feed(0.045, 6)
  feed(0, Math.ceil(1200 * 48000 / 2048000))
  assert.deepEqual(events, ['start', 'submit'])
  assert.equal(pcm(submitted[0])[0], Math.trunc(0.031 * 32767))
  await recorder.close()
})

test('a soft reply immediately after playback survives the echo tail', async () => {
  const { feed, recorder, state, events, submitted } = setup()
  await recorder.open()
  state.speaking = false
  recorder.notifyAvatarStoppedSpeaking()
  feed(0.018, 3)
  feed(0.031, 5)
  feed(0, Math.ceil(1200 * 48000 / 2048000))
  assert.deepEqual(events, ['start', 'submit'])
  assert.equal(pcm(submitted[0])[0], Math.trunc(0.018 * 32767))
  await recorder.close()
})

test('room noise, a loud single-frame spike and fluctuating low-level playback do not trigger', async () => {
  const { feed, recorder, events, diagnostics } = setup()
  await recorder.open()
  feed(0.007, 24)
  feed(0.14)
  feed(0.006, 8)
  feed(0.016, 40)
  for (let i = 0; i < 8; i++) {
    feed(0.022, 4)
    feed(0.013, 2)
  }
  assert.deepEqual(events, [])
  assert.ok(diagnostics.length < 40)
  assert.equal(diagnostics[0].echoCancellation, true)
  assert.ok(diagnostics.every(sample => !('deviceId' in sample)))
  feed(0.042, 5)
  assert.deepEqual(events, ['interrupt', 'start'])
  await recorder.close()
})

test('actual disabled AEC raises the gate without disabling interruption', async () => {
  const { feed, recorder, events, diagnostics } = setup(48000, 'auto_vad', false)
  await recorder.open()
  assert.equal(diagnostics[0].echoCancellation, false)
  feed(0.023, 5)
  assert.deepEqual(events, [])
  feed(0.047, 6)
  assert.deepEqual(events, ['interrupt', 'start'])
  await recorder.close()
})

test('three consecutive interruptions do not replay a previous recording', async () => {
  const { feed, recorder, state, submitted, events } = setup()
  await recorder.open()
  for (const level of [0.051, 0.041, 0.031]) {
    state.speaking = true
    feed(level, 8)
    feed(0, Math.ceil(1200 * 48000 / 2048000))
    assert.equal(pcm(submitted.at(-1)!)[0], Math.trunc(level * 32767))
  }
  assert.equal(submitted.length, 3)
  assert.deepEqual(events, Array(3).fill(['interrupt', 'start', 'submit']).flat())
  await recorder.close()
})

test('interrupted and ordinary speech both preserve the correction pause', async () => {
  const { feed, recorder, events, submitted } = setup(48000, 'auto_vad', true, 'daily_talk')
  await recorder.open()
  feed(0.037, 8)
  feed(0, 20)
  assert.deepEqual(events, ['interrupt', 'start'])
  feed(0.045, 8)
  feed(0, 25)
  assert.equal(submitted.length, 0)
  feed(0)
  assert.equal(submitted.length, 1)
  assert.equal(pcm(submitted[0])[28 * 512], Math.trunc(0.045 * 32767))
  feed(0.045, 8)
  feed(0, Math.ceil(1100 * 48000 / 2048000))
  assert.equal(submitted.length, 2)
  await recorder.close()
})

test('persistent high-frequency noise does not qualify as speech', async () => {
  const { processor, recorder, events } = setup()
  await recorder.open()
  const hiss = Float32Array.from({ length: 2048 }, (_, i) => i % 4 < 2 ? 0.04 : -0.04)
  for (let i = 0; i < 12; i++) {
    processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => hiss },
      outputBuffer: { getChannelData: () => new Float32Array(2048) },
    } as unknown as AudioProcessingEvent)
  }
  assert.deepEqual(events, [])
  await recorder.close()
})

test('paused recognition does not auto-trigger while idle, normal speech still submits once', async () => {
  const { feed, recorder, state, events } = setup()
  await recorder.open()
  state.speaking = false
  state.paused = true
  feed(0.09, 20)
  assert.deepEqual(events, [])
  state.paused = false
  feed(0, 20)
  feed(0.028, 6)
  assert.ok(recorder.flushCurrentUtterance())
  assert.equal(recorder.flushCurrentUtterance(), false)
  assert.deepEqual(events, ['start', 'submit'])
  await recorder.close()
})

test('manual mode waits for explicit start, never auto-interrupts or auto-submits', async () => {
  const { feed, recorder, events } = setup(48000, 'manual')
  await recorder.open()
  feed(0.080, 8)
  assert.deepEqual(events, [])
  recorder.startManualCapture()
  feed(0.04, 6)
  feed(0, 14)
  assert.deepEqual(events, ['start'])
  assert.equal(pcm(recorder.finishManualCapture()!).length, 20 * 512)
  assert.equal(recorder.finishManualCapture(), null)
  await recorder.close()
})

test('close during a permission request stops the late track without opening an audio context', async () => {
  const { recorder, stream, mediaDevices, counts, processor } = setup()
  let grant!: (s: typeof stream) => void
  mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve })
  const opening = recorder.open()
  await recorder.close()
  grant(stream)
  await assert.rejects(opening, { name: 'AbortError' })
  assert.equal(counts().stopCount, 1)
  assert.equal(processor.onaudioprocess, null)
})

test('duplicate opens share capture, muting drops buffered audio and ignores queued callbacks', async () => {
  const { recorder, feed, counts, processor, events } = setup()
  await Promise.all([recorder.open(), recorder.open()])
  const queued = processor.onaudioprocess
  feed(0.040, 2)
  await recorder.close()
  feed(0.040, 8, queued)
  await recorder.close()
  assert.deepEqual(counts(), { openCount: 1, stopCount: 1, closeCount: 1 })
  assert.deepEqual(events, [])
  await recorder.open()
  feed(0.040)
  assert.deepEqual(events, [])
  await recorder.close()
})

test('streamed playback reference ignores matching audio, then resets on a new turn', async () => {
  const { recorder, feed, events } = setup()
  await recorder.open()
  const reference = Int16Array.from({ length: 8 * 1024 }, (_, i) => i % 64 < 32 ? 7000 : -7000)
  recorder.addPlaybackReference(reference.slice(0, 2051).buffer)
  recorder.addPlaybackReference(reference.slice(2051).buffer)
  feed(0.035, 6)
  assert.deepEqual(events, [])
  recorder.resetPlaybackReference()
  feed(0.035, 6)
  assert.deepEqual(events, ['interrupt', 'start'])
  await recorder.close()
})

test('the playback reference is bounded and close discards the previous reference', async () => {
  const { recorder, feed, events, state } = setup()
  await recorder.open()
  const reference = Int16Array.from({ length: 6 * 1024 }, (_, i) => i % 64 < 32 ? 7000 : -7000)
  recorder.addPlaybackReference(reference.buffer)
  recorder.addPlaybackReference(new Int16Array(20 * 24000).buffer)
  feed(0.035, 6)
  assert.deepEqual(events, ['interrupt', 'start'])
  recorder.addPlaybackReference(reference.buffer)
  await recorder.close()
  state.speaking = true
  await recorder.open()
  feed(0.035, 6)
  assert.deepEqual(events, ['interrupt', 'start', 'interrupt', 'start'])
  await recorder.close()
})

test('direct handoff keeps a correction pause, without firing an extra interrupt or forcing another turn', async () => {
  const { feed, recorder, state, events, submitted } = setup(48000, 'auto_vad', true, 'daily_talk')
  await recorder.open()
  state.speaking = false
  recorder.notifyAvatarStoppedSpeaking()
  recorder.expectFollowUp()
  feed(0.045, 12)
  feed(0, 15)
  assert.deepEqual(events, ['start'])
  feed(0.037, 10)
  feed(0, 26)
  assert.equal(submitted.length, 1)
  assert.equal(pcm(submitted[0])[27 * 512], Math.trunc(0.037 * 32767))
  feed(0.044, 8)
  feed(0, Math.ceil(1100 * 48000 / 2048000))
  assert.deepEqual(events, ['start', 'submit', 'start', 'submit'])
  await recorder.close()
})

test('manual stop never records silence and its follow-up window expires', async () => {
  const { feed, recorder, state, events } = setup(48000, 'auto_vad', true, 'daily_talk')
  await recorder.open()
  state.speaking = false
  recorder.expectFollowUp(2000)
  feed(0, 55)
  assert.deepEqual(events, [])
  feed(0.036, 10)
  feed(0, Math.ceil(1100 * 48000 / 2048000))
  assert.deepEqual(events, ['start', 'submit'])
  await recorder.close()
})
