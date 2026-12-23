import { hasClick, hasVoicedSound } from './voiceEvidence'
import { EchoReference } from './echoReference'

export const MIC_SAMPLE_RATE = 12000

export function base64ToAlignedPcmBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const evenLen = binary.length - (binary.length % 2)
  const buffer = new ArrayBuffer(evenLen)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < evenLen; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return buffer
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    const chunk = bytes.subarray(i, i + 0x8000)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

export function resampleMono(
  input: Float32Array,
  inputRate: number,
  outputRate: number,
  outputLength = Math.max(1, Math.round((input.length * outputRate) / inputRate)),
): Float32Array {
  if (inputRate === outputRate) return input
  const output = new Float32Array(outputLength)
  const ratio = (input.length - 1) / Math.max(1, outputLength - 1)
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const next = Math.min(idx + 1, input.length - 1)
    const frac = pos - idx
    output[i] = input[idx] * (1 - frac) + input[next] * frac
  }
  return output
}

export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  return out
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i += 1) {
    sum += samples[i] * samples[i]
  }
  return Math.sqrt(sum / samples.length)
}

export function encodeWavFromInt16Chunks(chunks: Int16Array[], sampleRate = MIC_SAMPLE_RATE): ArrayBuffer {
  let totalSamples = 0
  for (const c of chunks) totalSamples += c.length

  const dataByteLen = totalSamples * 2
  const buffer = new ArrayBuffer(44 + dataByteLen)
  const view = new DataView(buffer)

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i))
    }
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataByteLen, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataByteLen, true)

  let byteOffset = 44
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      view.setInt16(byteOffset, chunk[i], true)
      byteOffset += 2
    }
  }

  return buffer
}

export interface VadMicOptions {
  mode: 'auto_vad' | 'manual'
  getScenarioId?: () => string | undefined
  isAvatarSpeaking: () => boolean
  shouldPauseAutoVad: () => boolean
  onLevel: (rms: number) => void
  onBargeIn: () => void
  onSpeechStart: () => void
  onSpeechProgress?: (durationSec: number) => void
  onLimitWarning?: (remainingSec: number) => void
  // Monotonic local timestamp of detected speech, never the end of the silence timeout.
  onLastVoice?: (at: number) => void
  onSpeechDiscarded?: () => void
  onUtteranceComplete: (wavBuffer: ArrayBuffer, reason: 'silence' | 'limit' | 'flush') => void
  onDiagnostic?: (sample: Record<string, number | string | boolean>) => void
}

// Initial barge-in settings, measured in captured audio time (not callback intervals).
const PRE_ROLL_MS = 640
// Ordinary speech can take more than 640 ms to establish voiced evidence
// across a soft initial word. Avoid extending playback bleed during barge-in.
const ANSWER_LEAD_MS = 740
const BARGE_CONFIRM_MS = 120
const ECHO_TAIL_MS = 140
const MIN_SPEECH_MS = 150

function limitsFor(scenarioId?: string) {
  switch (scenarioId) {
    case 'daily_talk': return { pauseMs: 1100, maxMs: 20_000 }
    case 'biz_pitch': return { pauseMs: 1100, maxMs: 30_000 }
    default: return { pauseMs: 1200, maxMs: 45_000 }
  }
}

// A high zero-crossing rate is typical of hiss. Keep these frames in the pre-roll
// (they can be consonants), but don't let broadband noise alone interrupt playback.
function isBroadbandNoise(frame: Float32Array, sampleRate: number) {
  const limit = 7000 * frame.length / sampleRate
  let crossings = 0
  for (let i = 1; i < frame.length; i++) {
    if ((frame[i] < 0) !== (frame[i - 1] < 0) && ++crossings > limit) return true
  }
  return false
}

export class SmartVoiceRecorder {
  private context: AudioContext | null = null
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null
  private opening: Promise<void> | null = null
  private generation = 0

  private preRoll: Int16Array[] = []
  private recorded: Int16Array[] = []
  private capturingSpeech = false
  private captureStartedAt = 0
  private limits = limitsFor()
  private warnedSeconds = 0
  private onsetFrames = 0
  private onsetAt = 0
  private activeSpeechMs = 0
  private silenceMs = 0
  private clickUntil = 0
  private voicedMs = 0
  private bargeMs = 0
  private interruptedPlayback = false
  private followUpUntil = 0
  private followUp = false
  private noiseFloor = 0.008
  private echoFloor = 0
  private recentEchoUntil = 0
  private playback = new EchoReference()
  private aecDisabled = false
  private utterancePeak = 0
  private audioMs = 0
  private echoCooldownUntil = 0
  private lastDiagnosticMs = -Infinity
  private options: VadMicOptions

  constructor(options: VadMicOptions) {
    this.options = options
  }

  get isCapturing() { return this.capturingSpeech }

  updateMode(mode: 'auto_vad' | 'manual') {
    if (this.options.mode !== mode) {
      this.resetBuffers()
      this.options.mode = mode
    }
  }

  addPlaybackReference(pcm: ArrayBuffer) {
    if (this.options.mode === 'auto_vad' && pcm.byteLength >= 2) this.playback.add(pcm)
  }

  resetPlaybackReference() {
    this.playback.reset()
    this.echoFloor = 0
    this.recentEchoUntil = 0
    this.followUpUntil = 0
  }

  // A correction can straddle the last syllable or follow a manual stop.
  // Keep a short window for that single next utterance, without forcing recording.
  expectFollowUp(windowMs = PRE_ROLL_MS) {
    if (!this.capturingSpeech) this.followUpUntil = this.audioMs + windowMs
  }

  // AvatarKit may report idle synchronously inside interrupt(). Never clear candidate audio here.
  notifyAvatarStoppedSpeaking(cooldownMs = ECHO_TAIL_MS) {
    if (!this.capturingSpeech) this.echoCooldownUntil = this.audioMs + Math.max(0, cooldownMs)
  }

  flushCurrentUtterance(): boolean {
    if (!this.capturingSpeech || this.audioMs - this.captureStartedAt < MIN_SPEECH_MS) return false
    this.submit('flush')
    return true
  }

  private submit(reason: 'silence' | 'limit' | 'flush') {
    const chunks = this.recorded
    this.resetBuffers()
    this.options.onUtteranceComplete(encodeWavFromInt16Chunks(chunks), reason)
  }

  private resetBuffers() {
    this.preRoll = []
    this.recorded = []
    this.capturingSpeech = false
    this.captureStartedAt = 0
    this.onsetFrames = 0
    this.onsetAt = 0
    this.activeSpeechMs = 0
    this.silenceMs = 0
    this.warnedSeconds = 0
    this.clickUntil = 0
    this.voicedMs = 0
    this.bargeMs = 0
    this.interruptedPlayback = false
    this.followUp = false
    this.utterancePeak = 0
  }

  open(): Promise<void> {
    if (this.opening) return this.opening
    if (this.context) return Promise.resolve()
    const generation = this.generation
    this.opening = this.attach(generation).finally(() => {
      if (generation === this.generation) this.opening = null
    })
    return this.opening
  }

  private async attach(generation: number) {
    const devices = navigator.mediaDevices
    if (!devices?.getUserMedia) throw new Error('当前页面无法访问麦克风，请使用本机地址或 HTTPS。')
    const stream = await devices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (generation !== this.generation) {
      stream.getTracks().forEach((track) => track.stop())
      throw new DOMException('Microphone opening cancelled', 'AbortError')
    }

    this.stream = stream
    try {
      const context = new AudioContext()
      this.context = context
      if (context.state === 'suspended') await context.resume()
      if (generation !== this.generation) throw new DOMException('Microphone opening cancelled', 'AbortError')

      const settings = stream.getAudioTracks?.()[0]?.getSettings?.()
      this.aecDisabled = settings?.echoCancellation === false
      const source = context.createMediaStreamSource(stream)
      this.source = source
      const processor = context.createScriptProcessor(2048, 1, 1)
      this.processor = processor
      processor.onaudioprocess = (event) => {
        event.outputBuffer.getChannelData(0).fill(0)
        if (generation !== this.generation) return
        this.processFrame(event.inputBuffer.getChannelData(0), context.sampleRate)
      }
      source.connect(processor)
      processor.connect(context.destination)
      this.options.onDiagnostic?.({
        event: 'mic_open',
        sampleRate: context.sampleRate,
        echoCancellation: settings?.echoCancellation ?? 'unknown',
        noiseSuppression: settings?.noiseSuppression ?? 'unknown',
        autoGainControl: settings?.autoGainControl ?? 'unknown',
      })
    } catch (err) {
      if (generation === this.generation) await this.close()
      throw err
    }
  }

  private processFrame(input: Float32Array, sampleRate: number) {
    const capturedAt = performance.now()
    const frameMs = input.length * 1000 / sampleRate
    const frameStart = this.audioMs
    this.audioMs += frameMs
    const rms = computeRms(input)
    this.options.onLevel(rms)
    // Round cumulative positions so a 44.1 kHz input does not drift over a long answer.
    const samples = Math.round(this.audioMs * MIC_SAMPLE_RATE / 1000) - Math.round(frameStart * MIC_SAMPLE_RATE / 1000)
    const pcm = floatToInt16(resampleMono(input, sampleRate, MIC_SAMPLE_RATE, samples))
    const manual = this.options.mode === 'manual'
    if (this.capturingSpeech) {
      this.recorded.push(pcm)
      const elapsed = this.audioMs - this.captureStartedAt
      this.options.onSpeechProgress?.(Math.min(elapsed, this.limits.maxMs) / 1000)
      this.diagnose('capturing', rms)
      this.utterancePeak = Math.max(this.utterancePeak, rms)
      // A loud stressed syllable must not make the following quiet words count as silence.
      const keepSpeakingThreshold = Math.max(0.010, this.noiseFloor * 1.55, Math.min(0.030, this.utterancePeak * 0.14))
      if (rms > keepSpeakingThreshold && !hasClick(input, sampleRate, rms)) {
        this.activeSpeechMs += frameMs
        this.silenceMs = 0
        if (this.options.onLastVoice && hasVoicedSound(input, sampleRate, this.playback, frameStart)) {
          this.options.onLastVoice(capturedAt)
        }
      } else {
        this.silenceMs += frameMs
      }

      const remaining = Math.ceil((this.limits.maxMs - elapsed - 1e-6) / 1000)
      if (remaining > 0 && remaining <= 5 && remaining !== this.warnedSeconds) {
        this.warnedSeconds = remaining
        this.options.onLimitWarning?.(remaining)
      }
      // Keep the correction window if a scenario is tuned for faster responses later.
      const pause = this.interruptedPlayback || this.followUp ? Math.max(1100, this.limits.pauseMs) : this.limits.pauseMs
      const limit = remaining <= 0
      if (limit || (!manual && this.silenceMs + 1e-6 >= pause)) {
        const genuine = manual || this.interruptedPlayback ||
          (this.activeSpeechMs >= MIN_SPEECH_MS && this.utterancePeak >= Math.max(0.019, this.noiseFloor * 2.4))
        if (genuine) {
          this.submit(limit ? 'limit' : 'silence')
        } else {
          this.resetBuffers()
          this.options.onSpeechDiscarded?.()
        }
      }
      return
    }
    if (manual) return

    const speaking = this.options.isAvatarSpeaking()
    const tail = this.audioMs < this.echoCooldownUntil
    const paused = !speaking && this.options.shouldPauseAutoVad()
    this.preRoll.push(pcm)
    const leadMs = speaking || tail || this.audioMs < this.followUpUntil ? PRE_ROLL_MS : ANSWER_LEAD_MS
    while (this.preRoll.length > Math.ceil(leadMs / frameMs)) this.preRoll.shift()
    if (paused) {
      this.onsetFrames = 0
      this.voicedMs = 0
      this.bargeMs = 0
      this.utterancePeak = 0
      this.diagnose('paused', rms)
      return
    }

    // Keep the room noise estimate separate from residual speaker bleed after browser AEC.
    // Only learn sub-threshold playback levels so the user's first syllable cannot raise its own gate.
    if (!speaking && !tail) {
      this.echoFloor = 0
      if (rms < this.noiseFloor * 1.9) {
        this.noiseFloor = Math.max(0.004, Math.min(0.024, this.noiseFloor * 0.94 + rms * 0.06))
      }
    }
    const normalThreshold = Math.max(0.016, this.noiseFloor * 2.35)
    const onsetGate = Math.max(0.018, this.noiseFloor * 2.25) + this.echoFloor * 0.5
    const bargeThreshold = this.playback.ready && !this.aecDisabled
      ? Math.max(0.012, this.noiseFloor * 1.6, this.echoFloor * 1.75)
      : Math.max(onsetGate, this.echoFloor * 2.2) * (this.aecDisabled ? 1.4 : 1)
    // Hysteresis helps softer syllables count once a strong candidate has begun.
    const threshold = speaking || tail ? bargeThreshold * (this.onsetFrames ? 0.7 : 1) : normalThreshold
    const candidate = rms > threshold && (!speaking || !isBroadbandNoise(input, sampleRate))
    // Quiet playback can still establish alignment before a key lands.
    const matched = (speaking || tail) && rms > 0.005 && this.playback.matches(input, sampleRate, frameStart)
    const echo = candidate && matched
    if (echo) this.recentEchoUntil = this.audioMs + 180
    const above = candidate && !echo
    if (speaking && rms <= threshold && !this.bargeMs) {
      this.echoFloor += (Math.min(0.024, rms) - this.echoFloor) * (1 - Math.exp(-frameMs / 320))
    }

    // Bound evidence so a long non-speech noise cannot pre-fill the next onset.
    // Keep the ordinary three-frame onset reachable even at 16 kHz (128 ms buffers).
    const maxFrames = Math.max(3, Math.ceil(220 / frameMs))
    if (above && !this.onsetFrames) {
      // A speaker can start partway through a callback. Don't charge that leading silence
      // against a 30-second answer that is exactly at the scenario limit.
      const first = input.findIndex(value => Math.abs(value) >= threshold)
      this.onsetAt = frameStart + Math.max(0, first) * 1000 / sampleRate
    }
    this.onsetFrames = above ? Math.min(maxFrames, this.onsetFrames + 1) : Math.max(0, this.onsetFrames - 1)
    this.bargeMs = this.onsetFrames * frameMs

    // Retain unvoiced consonants, but require independent voiced evidence.
    // A recent impact needs more evidence, without muting the microphone.
    const click = rms > 0.006 && !matched && hasClick(input, sampleRate, rms)
    if (click) this.clickUntil = this.audioMs + 260
    const voice = above && hasVoicedSound(input, sampleRate, this.playback, frameStart)
    if (!this.onsetFrames || (click && !voice)) this.voicedMs = 0
    else if (voice) this.voicedMs += frameMs
    else this.voicedMs = Math.max(0, this.voicedMs - 0.4 * frameMs)
    if (!this.voicedMs) this.utterancePeak = 0
    if (voice) this.utterancePeak = Math.max(rms, this.utterancePeak)
    // A nearby confirmed playback match warrants another ~50 ms of evidence.
    const confirmationMs = BARGE_CONFIRM_MS + (this.audioMs < this.recentEchoUntil ? 50 : 0)
    const requiredVoiceMs = this.audioMs < this.clickUntil ? 100 : 55
    const confirmed = !click && above && this.voicedMs >= requiredVoiceMs && (speaking
      ? this.bargeMs >= confirmationMs && this.onsetFrames >= 2
      : !tail && this.onsetFrames >= 3)
    if (!confirmed) {
      this.diagnose(click ? 'impact' : echo ? 'echo' : above && !voice ? 'non_voice' : 'monitor', rms, threshold, speaking)
      return
    }

    // Commit the new recording BEFORE any callback that can synchronously stop the old playback.
    this.recorded = this.preRoll
    this.capturingSpeech = true
    this.interruptedPlayback = speaking
    this.followUp = this.followUpUntil > 0 && this.audioMs - this.bargeMs < this.followUpUntil
    this.followUpUntil = 0
    this.limits = limitsFor(this.options.getScenarioId?.())
    // The pre-roll protects the first words. It must not reduce the user's speaking time.
    this.captureStartedAt = Math.max(this.onsetAt, this.audioMs - this.bargeMs)
    this.activeSpeechMs = this.bargeMs
    this.silenceMs = 0
    this.diagnose(speaking ? 'barge_in' : 'speech_start', rms, threshold, speaking)
    this.preRoll = []
    this.voicedMs = 0
    this.bargeMs = 0
    this.onsetFrames = 0
    if (speaking) this.options.onBargeIn()
    if (this.capturingSpeech) this.options.onSpeechStart()
    if (this.capturingSpeech) this.options.onLastVoice?.(capturedAt)
  }

  private diagnose(event: string, rms: number, threshold = 0, speaking = false) {
    if (!this.options.onDiagnostic) return
    if (event !== 'barge_in' && event !== 'speech_start' && this.audioMs - this.lastDiagnosticMs < 200) return
    this.lastDiagnosticMs = this.audioMs
    this.options.onDiagnostic({
      event, audioMs: Math.round(this.audioMs), rms, threshold, speaking,
      noiseFloor: this.noiseFloor, echoFloor: this.echoFloor, candidateMs: Math.round(this.bargeMs),
      voicedMs: Math.round(this.voicedMs), recentImpact: this.audioMs < this.clickUntil,
      capturing: this.capturingSpeech, bufferedFrames: this.preRoll.length,
    })
  }

  startManualCapture() {
    this.resetBuffers()
    this.capturingSpeech = true
    this.limits = limitsFor(this.options.getScenarioId?.())
    this.captureStartedAt = this.audioMs
    this.options.onSpeechStart()
  }

  finishManualCapture(): ArrayBuffer | null {
    if (!this.capturingSpeech) return null
    const chunks = this.recorded
    const elapsed = this.audioMs - this.captureStartedAt
    this.resetBuffers()
    if (elapsed < MIN_SPEECH_MS) return null
    return encodeWavFromInt16Chunks(chunks)
  }

  async close(): Promise<void> {
    this.generation += 1
    this.opening = null
    this.resetBuffers()
    this.echoCooldownUntil = this.audioMs = 0
    this.resetPlaybackReference()
    this.noiseFloor = 0.008
    this.lastDiagnosticMs = -Infinity
    const { context, processor, source, stream } = this
    this.processor = null
    this.source = null
    this.stream = null
    this.context = null
    // Release ownership synchronously, including on a second end click.
    // A node may already be detached if the browser revoked device access.
    if (processor) processor.onaudioprocess = null
    try { processor?.disconnect() } catch {}
    try { source?.disconnect() } catch {}
    for (const track of stream?.getTracks() ?? []) {
      try { track.stop() } catch {}
    }
    if (context && context.state !== 'closed') await context.close()
  }
}
