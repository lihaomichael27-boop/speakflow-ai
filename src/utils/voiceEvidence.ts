import type { EchoReference } from './echoReference'

const RATE = 8000

// The detector runs only on candidates. Downmix a separate analysis buffer so
// echo subtraction, filtering and rejected clicks never modify the WAV pre-roll.
export function hasVoicedSound(frame: Float32Array, sampleRate: number, reference: EchoReference, atMs: number) {
  const step = sampleRate / RATE
  const length = Math.floor(frame.length / step)
  if (length < 80) return false
  const signal = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const start = Math.round(i * step)
    const end = Math.round((i + 1) * step)
    let value = 0
    for (let j = start; j < end; j++) value += frame[j]
    signal[i] = value / (end - start)
  }
  reference.suppressPlayback(signal, atMs)

  const bins = new Float32Array(8)
  let total = 0, peak = 0, first = 0, second = 0
  let differences = 0, curvature = 0
  let prev = 0, prev2 = 0
  for (let i = 0; i < length; i++) {
    const x = signal[i]
    const energy = x * x
    peak = Math.max(peak, energy)
    bins[Math.floor(8 * i / length)] += energy
    total += energy
    if (i < length / 2) first += energy
    else second += energy
    if (i) differences += (x - prev) ** 2
    if (i > 1) curvature += (x + prev2 - 2 * prev) ** 2
    signal[i] = x - prev * 0.4
    prev2 = prev
    prev = x
  }
  // A keystroke often concentrates most of its energy in just one quarter
  // of the frame, even when its resonance lasts into the next callback.
  if (total < length * 0.005 ** 2 || peak > 22 * total / length) return false
  if (Math.min(first, second) < 0.135 * total) return false
  for (let i = 1; i < bins.length; i++) {
    if (bins[i - 1] + bins[i] > total * 0.56) return false
  }
  // Reject rumble and single tones using the first and second differences.
  if (differences < total * 0.087 || curvature * total < 1.42 * differences ** 2) return false

  // Look for a repeating waveform in the pitch range of speech. Normalize by
  // the energy of both windows, so a decaying impact gets a lower score.
  const lastLag = Math.min(Math.floor(length / 2), Math.round(RATE / 70))
  for (let lag = Math.round(RATE / 425); lag <= lastLag; lag++) {
    let dot = 0, sum = 0
    for (let i = lag; i < length; i++) {
      const a = signal[i], b = signal[i - lag]
      dot += a * b
      sum += a * a + b * b
    }
    if (2 * dot > 0.37 * sum) return true
  }
  return false
}

// Find a sharp burst of high-frequency energy in overlapping 4 ms windows.
// This is purely acoustic. No keystrokes or text input are monitored.
export function hasClick(frame: Float32Array, sampleRate: number, rms: number) {
  const size = Math.max(1, Math.round(0.002 * sampleRate))
  let max = 0, total = 0, prev = 0
  for (let i = 1; i < frame.length; i += size) {
    let local = 0
    const end = Math.min(i + size, frame.length)
    for (let j = i; j < end; j++) local += (frame[j] - frame[j - 1]) ** 2
    max = Math.max(max, local + prev)
    prev = local
    total += local
  }
  return max > size * 2 * Math.max(0.011, rms * 0.58) ** 2 && max > 0.39 * total
}
