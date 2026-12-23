// Local-only comparison with recent 24 kHz PCM handed to AvatarKit. The SDK may
// buffer whole sentences, so microphone and playback clocks cannot be aligned by arrival time.
const RATE = 4000
const CAPACITY = RATE * 20
const MAX_COMPARISONS = 512

// Apply the same light two-tap smoothing to both fingerprints. This reduces
// phase sensitivity near the downsampled Nyquist frequency without filtering
// the actual recording or changing the level used for voice detection.
function smooth(current: number, previous: number) {
  return 0.88 * current + 0.12 * previous
}

export class EchoReference {
  // Retain the original playback clock for local projection after a confident match.
  private pcm = new Int16Array(CAPACITY * 6)
  private written = 0
  private alignment?: { atMs: number, position: number }
  private samples = new Float32Array(CAPACITY)
  private previous = 0
  private next = 0
  private size = 0
  private sum = 0
  private pending = 0

  get ready() {
    return this.size >= 128
  }

  reset() {
    this.alignment = undefined
    this.written = 0
    this.pcm.fill(0)
    this.samples.fill(0)
    this.previous = this.next = this.size = this.sum = this.pending = 0
  }

  add(pcm: ArrayBuffer) {
    const source = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2))
    for (const value of source) {
      this.pcm[this.written++ % this.pcm.length] = value
      this.sum += value
      if (++this.pending === 6) {
        const raw = this.sum / (6 * 32768)
        this.samples[this.next] = smooth(raw, this.previous)
        this.previous = raw
        this.next = (this.next + 1) % CAPACITY
        this.size = Math.min(this.size + 1, CAPACITY)
        this.sum = this.pending = 0
      }
    }
  }

  // Only remove the correlated part from the analysis buffer. Never modify the recording.
  suppressPlayback(samples: Float32Array, atMs: number) {
    const ref = this.alignment
    if (!ref || atMs - ref.atMs > 1200) return
    // Convert elapsed milliseconds to 24 kHz samples and refine the lag
    // around the 4 kHz match. Each analysis sample covers three PCM samples.
    const predicted = Math.round(ref.position + 24 * (atMs - ref.atMs))
    const n = samples.length
    const ring = this.pcm
    const oldest = Math.max(0, this.written - ring.length)
    if (predicted + 8 < oldest || predicted - 8 + n * 3 > this.written) return
    let level = 0
    for (const sample of samples) level += sample * sample
    let best = 0, position = 0, scale = 0
    for (let start = Math.max(oldest, predicted - 8); start <= Math.min(predicted + 8, this.written - n * 3); start++) {
      let dot = 0, power = 0
      for (let i = 0, k = start; i < n; i++, k += 3) {
        const value = ring[k % ring.length] + ring[(k + 1) % ring.length] + ring[(k + 2) % ring.length]
        dot += samples[i] * value
        power += value * value
      }
      if (power && dot * dot > best * power) {
        position = start
        best = dot * dot / power
        scale = dot / power
      }
    }
    if (!best || best < level * 0.045) return
    for (let i = 0, k = position; i < n; i++, k += 3) {
      samples[i] -= scale * (ring[k % ring.length] + ring[(k + 1) % ring.length] + ring[(k + 2) % ring.length])
    }
  }

  matches(input: Float32Array, sampleRate: number, atMs: number) {
    // Examine up to 32 ms. Skip comparison when there isn't enough signal.
    const count = Math.min(128, Math.floor(input.length * RATE / sampleRate))
    if (count < 64 || this.size < count) return false
    const mic = new Float32Array(count)
    let previous = 0
    let energy = 0
    let fingerprint = 0
    for (let i = 0; i < count; i++) {
      const start = Math.round(i * sampleRate / RATE)
      const end = Math.round((i + 1) * sampleRate / RATE)
      let value = 0
      for (let j = start; j < end; j++) value += input[j]
      const raw = value / (end - start)
      value = smooth(raw, previous)
      previous = raw
      mic[i] = value
      energy += value * value
      if (i < 32) fingerprint = (fingerprint << 1) | Number(value > 0)
    }
    if (energy < count * 0.004 ** 2) return false

    // Screen possible delays by 32 sign bits. Only compute normalized correlation
    // for close matches (including inverted polarity), with a bounded amount of work.
    const start = this.size === CAPACITY ? this.next : 0
    // Multiple cycles of one vowel can resemble the input. Use the strongest
    // match within the work budget to avoid anchoring to the previous cycle.
    let best = 0, position = 0
    const oldest = this.written - this.pending - 6 * this.size
    const compare = (index: number) => {
      let dot = 0
      let power = 0
      const offset = start + index
      for (let k = 0; k < count; k++) {
        const ref = this.samples[(offset + k) % CAPACITY]
        dot += mic[k] * ref
        power += ref * ref
      }
      if (!power) return
      let explained = dot * dot / power
      // Compensate for non-integer playback delays without searching at the full input rate.
      if (explained > 0.7 ** 2 * energy && offset > start && offset + count < start + this.size) {
        for (const shift of [-1, 1]) {
          let neighborDot = 0
          let neighborPower = 0
          let cross = 0
          for (let k = 0; k < count; k++) {
            const neighbor = this.samples[(offset + k + shift) % CAPACITY]
            neighborDot += mic[k] * neighbor
            neighborPower += neighbor * neighbor
            cross += this.samples[(offset + k) % CAPACITY] * neighbor
          }
          // Fit the fractional delay rather than assuming a half-sample offset.
          // Only interpolate between the two samples, never extrapolate.
          const det = power * neighborPower - cross * cross
          if (det > 1e-8 * power * neighborPower) {
            const a = (dot * neighborPower - neighborDot * cross) / det
            const b = (neighborDot * power - dot * cross) / det
            if (a * b >= 0) explained = Math.max(explained, a * dot + b * neighborDot)
          }
        }
      }
      // Keep mixed speech when the portion not explained by playback remains substantial.
      if (explained > best && explained > 0.92 ** 2 * energy && energy - explained < count * 0.012 ** 2) {
        best = explained
        position = oldest + 6 * index
      }
    }

    // Track a moving source locally before scanning the ring. Otherwise a
    // sustained vowel can exhaust the search budget on older pitch cycles.
    const ref = this.alignment
    if (ref && atMs - ref.atMs < 1200) {
      const predicted = Math.round((ref.position + 24 * (atMs - ref.atMs) - oldest) / 6)
      for (let i = Math.max(0, predicted - 4); i <= Math.min(this.size - count, predicted + 4); i++) compare(i)
      if (best) {
        this.alignment = { atMs, position }
        return true
      }
    }
    let signs = 0
    let checked = 0
    for (let i = 0; i <= this.size - count + 31; i++) {
      signs = (signs << 1) | Number(this.samples[(start + i) % CAPACITY] > 0)
      if (i < 31 || signs === 0 || signs === -1) continue
      let bits = signs ^ fingerprint
      bits -= (bits >>> 1) & 0x55555555
      bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333)
      const mismatches = (((bits + (bits >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
      if (mismatches > 6 && mismatches < 26) continue
      if (++checked > MAX_COMPARISONS) break

      compare(i - 31)
    }
    if (!best) return false
    this.alignment = { atMs, position }
    return true
  }
}
