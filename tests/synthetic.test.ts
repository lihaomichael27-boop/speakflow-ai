import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { computeRms, resampleMono, SmartVoiceRecorder } from '../src/utils/audioPipeline.ts'

/*
 * Optional offline fixtures. Generate mono PCM16 WAVs with meSpeak 2.0.2, voice en-us,
 * speed 165, rawdata "arraybuffer" at 22050 Hz, in a directory OUTSIDE the project.
 *   fern.wav  I was responsible of onboarding for a notes app called Fern.
 *   flow.wav  Actually, let me correct that. The project was called Flow, not Fern.
 *   echo.wav  That sounds like a really interesting project. Could you tell me more about your contribution?
 *   signup.wav  We cut signup from five steps to three. Completion rose from forty to fifty percent.
 * SPEAKFLOW_AUDIO_FIXTURES=../fixtures node --import tsx --test tests/synthetic.test.ts
 * This checks capture only. No SDK, real acoustic path, ASR or service calls.
 */
const folder = process.env.SPEAKFLOW_AUDIO_FIXTURES
const sampleRate = 48000
const frameSize = 2048
const pcmFrameSize = 512

function loadWav(path: string, rate = sampleRate) {
  const wav = readFileSync(path)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.toString('ascii', 36, 40), 'data')
  const raw = new Float32Array((wav.length - 44) / 2)
  for (let i = 0; i < raw.length; i++) raw[i] = wav.readInt16LE(44 + i * 2) / 32768
  return resampleMono(raw, wav.readUInt32LE(24), rate)
}

// Compute the expected 12 kHz PCM separately, using the encoder's per-frame linear interpolation.
function referencePcm(input: Float32Array, target: Int16Array, offset: number) {
  for (let j = 0; j < pcmFrameSize; j++) {
    const position = j * ((frameSize - 1) / (pcmFrameSize - 1))
    const i = Math.floor(position)
    const weight = position - i
    const sample = Math.fround(input[i] * (1 - weight) + input[Math.min(frameSize - 1, i + 1)] * weight)
    const clipped = Math.max(-1, Math.min(1, sample))
    target[offset + j] = Math.trunc(clipped * (clipped < 0 ? 32768 : 32767))
  }
}

function simulate(user: Float32Array, gain: number, echo: Float32Array, leak: number, useReference: boolean, offsetSamples = 0) {
  const frames = Math.ceil(user.length / frameSize)
  const reference = new Int16Array(frames * pcmFrameSize)
  const submissions: { firstFrame: number, samples: Int16Array }[] = []
  const interrupts: number[] = []
  let frame = -24 // 1024 ms of playback before speech
  let speaking = true
  const recorder: SmartVoiceRecorder = new SmartVoiceRecorder({
    mode: 'auto_vad',
    isAvatarSpeaking: () => speaking,
    shouldPauseAutoVad: () => false,
    onLevel: () => {},
    onBargeIn: () => {
      interrupts.push(frame)
      speaking = false
      recorder.resetPlaybackReference()
      recorder.notifyAvatarStoppedSpeaking()
    },
    onSpeechStart: () => {},
    onUtteranceComplete: wav => {
      const samples = new Int16Array(wav, 44)
      submissions.push({ firstFrame: frame + 1 - samples.length / pcmFrameSize, samples })
    },
  })
  if (useReference) {
    const pcm = Int16Array.from(resampleMono(echo, sampleRate, 24000), value => Math.round(value * 32767))
    for (let i = 0; i < pcm.length; i += 2051) {
      recorder.addPlaybackReference(pcm.slice(i, i + 2051).buffer)
    }
  }
  for (; frame < frames + 35; frame++) {
    const input = new Float32Array(frameSize)
    const residual = speaking ? leak : leak * Math.pow(0.4, frame - interrupts[0])
    for (let i = 0; i < frameSize; i++) {
      input[i] = gain * (user[frame * frameSize + i] ?? 0) +
        residual * (echo[(frame + 24) * frameSize + i - offsetSamples] ?? 0)
    }
    if (frame >= 0 && frame < frames) referencePcm(input, reference, frame * pcmFrameSize)
    // Inject only at the Web Audio frame boundary, skipping access to the system mic.
    recorder['processFrame'](input, sampleRate)
  }
  return { reference, submissions, interrupts }
}

if (!folder) {
  test.skip('synthetic capture requires SPEAKFLOW_AUDIO_FIXTURES (see fixture instructions in this file)', () => {})
} else {
  const echo = loadWav(join(folder, 'echo.wav'))
  // Sweep the relative timing of the two audio clocks, including non-integer
  // delays at 4 kHz. The capture and playback reference share no phase lock.
  for (const gain of [0.08, 0.12, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50]) {
    test('echo alone across 32 sample offsets at gain ' + gain + ' with reference', () => {
      const silence = new Float32Array(echo.length)
      for (let offset = -16; offset < 16; offset++) {
        const trial = simulate(silence, 0, echo, gain, true, offset)
        assert.equal(trial.interrupts.length, 0, 'false interrupt at offset ' + offset)
        assert.equal(trial.submissions.length, 0, 'false submission at offset ' + offset)
      }
    })
  }

  for (const leak of [0.05, 0.08, 0.10, 0.12, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50]) {
    const reference = leak > 0.12
    test('echo alone at gain ' + leak + ' reference=' + reference + ' should not interrupt', () => {
      const { submissions, interrupts } = simulate(new Float32Array(echo.length), 0, echo, leak, reference)
      assert.equal(interrupts.length, 0)
      assert.equal(submissions.length, 0)
    })
  }

  for (const name of ['fern', 'flow']) {
    const utterance = loadWav(join(folder, name + '.wav'))
    for (const gain of [0.15, 0.2, 0.25, 0.3, 0.5, 0.8, 1]) {
      for (const leak of [0, 0.08, 0.2]) {
        for (const withRef of gain < 0.2 || leak > 0.08 ? [true] : [false, true]) {
          const label = name + ' gain=' + gain + ' echo=' + leak + ' reference=' + withRef
          test(label + ' preserves the onset and full utterance', t => {
            const { reference, submissions, interrupts } = simulate(utterance, gain, echo, leak, withRef)
            assert.equal(interrupts.length, 1)
            assert.equal(submissions.length, 1)
            const delay = Math.round((interrupts[0] + 1) * frameSize * 1000 / sampleRate)
            t.diagnostic('Foreground RMS ' + (computeRms(utterance) * gain).toFixed(4) +
              ', simulated audio time to trigger ' + delay + ' ms')
            assert.ok(delay > 0 && delay <= 500, 'trigger outside the first 500 ms of speech')
            const { firstFrame, samples } = submissions[0]
            const offset = -firstFrame * pcmFrameSize
            assert.ok(offset >= 0, 'missing the start of the original audio')
            assert.ok(offset + reference.length <= samples.length, 'missing the end of the original audio')
            const captured = samples.subarray(offset, offset + reference.length)
            const onset = 7680 // 640 ms, including the first word
            assert.ok(reference.subarray(0, onset).some(s => s !== 0))
            assert.equal(captured.findIndex((s, i) => i < onset && s !== reference[i]), -1, 'first-word PCM differs')
            assert.equal(captured.findIndex((s, i) => s !== reference[i]), -1, 'full-utterance PCM differs')
          })
        }
      }
    }
  }
}

// Change only the inter-sentence silence. Do not add another pause on top of the original one.
function replacePause(input: Float32Array, rate: number, ms: number) {
  let start = 0, length = 0, run = 0
  for (let i = 0; i < input.length; i++) {
    if (Math.abs(input[i]) < 0.00005) {
      run++
    } else {
      if (i > run && run > length) {
        start = i - run
        length = run
      }
      run = 0
    }
  }
  assert.ok(length > rate * 0.2 && length < rate * 0.5)
  const target = Math.round(rate * ms / 1000)
  const output = new Float32Array(input.length - length + target)
  output.set(input.subarray(0, start))
  output.set(input.subarray(start + length), start + target)
  return output
}


function compareSignup(input: Float32Array, rate: number, id: string) {
  const wavs: Int16Array[] = []
  const common = {
    getScenarioId: () => id,
    isAvatarSpeaking: () => false, shouldPauseAutoVad: () => false,
    onLevel() {}, onSpeechStart() {}, onBargeIn: () => assert.fail('unexpected interruption'),
  }
  const automatic = new SmartVoiceRecorder({
    ...common, mode: 'auto_vad',
    onUtteranceComplete(wav, reason) {
      assert.equal(reason, 'silence')
      wavs.push(new Int16Array(wav, 44))
    },
  })
  const manual = new SmartVoiceRecorder({
    ...common, mode: 'manual',
    onUtteranceComplete: () => assert.fail('manual mode auto-submitted during the sentence'),
  })
  manual.startManualCapture()
  const frame = new Float32Array(frameSize)
  for (let pos = 0; pos < input.length; pos += frameSize) {
    frame.fill(0)
    frame.set(input.subarray(pos, pos + frameSize))
    manual['processFrame'](frame, rate)
    automatic['processFrame'](frame, rate)
  }
  const explicit = manual.finishManualCapture()
  assert.ok(explicit)
  const expected = new Int16Array(explicit, 44)
  assert.equal(expected.length, Math.round(Math.ceil(input.length / frameSize) * frameSize * 12000 / rate))
  frame.fill(0)
  for (let pos = 0; pos < rate * 1.3; pos += frameSize) automatic['processFrame'](frame, rate)
  assert.equal(wavs.length, 1)
  assert.equal(expected.findIndex((sample, i) => wavs[0][i] !== sample), -1,
    'automatic capture lost part of the same manual input')
}

if (folder) {
  for (const rate of [44100, 48000, 96000]) {
    const original = loadWav(join(folder, 'signup.wav'), rate)
    for (const pause of [0, 600, 1000]) {
      const input = pause ? replacePause(original, rate, pause) : original
      for (const id of ['interview', 'daily_talk', 'biz_pitch']) {
        const label = id + ' ' + rate + ' Hz ' + (pause ? pause + ' ms' : 'original pause')
        test(label + ' keeps both signup sentences in manual and automatic capture', () => {
          compareSignup(input, rate, id)
        })
      }
    }

    for (const gain of [0.3, 1]) {
      test('signup 1s pause and 16 onset offsets at ' + rate + ' Hz gain ' + gain, () => {
        const speech = replacePause(original, rate, 1000).map(x => x * gain)
        for (let offset = 0; offset < frameSize; offset += 128) {
          const input = new Float32Array(speech.length + offset)
          input.set(speech, offset)
          compareSignup(input, rate, 'daily_talk')
        }
      })
    }
  }
}
