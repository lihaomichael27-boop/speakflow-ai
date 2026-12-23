import express from 'express'
import { credential, getDashScopeHost } from './config.js'
import { transcribeViaDashScopeDirect } from './dashscopeDirect.js'
import { getModelPlan } from './models.js'
import { isValidHeardSpeech } from './speech.js'

const RATE = 12_000
const MAX_BYTES = 44 + 16 * RATE * 2
const errors = {
  format: [415, '请使用未压缩的 WAV 录音。'],
  invalid_audio: [400, '录音格式不正确，请重新录制。'],
  too_long: [413, '录音过长，请在 15 秒内读完短句。'],
  no_speech: [422, '没听清这句话，请靠近麦克风再读一次。'],
  busy: [429, '正在识别上一段录音，请稍后再试。'],
  config: [503, '复练需要配置百炼语音识别服务。'],
  permission: [403, '语音识别服务未授权，请检查账号权限。'],
  quota: [402, '语音识别可用额度不足，请在额度恢复后重试。'],
  rate_limit: [429, '语音识别服务暂时限流，请稍后再试。'],
  timeout: [504, '语音识别超时，请重新录制。'],
  unavailable: [502, '语音识别服务暂时不可用，请稍后再试。'],
} as const
type Failure = keyof typeof errors

// Accept only the canonical PCM16 mono file emitted by encodeWavFromInt16Chunks.
// Check both sizes before treating any bytes as samples (no extra RIFF chunks).
function inspect(wav: Buffer): Failure | number {
  if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.length % 2 ||
      wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('latin1', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== RATE || wav.readUInt32LE(28) !== RATE * 2 ||
      wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) {
    return 'invalid_audio'
  }
  const samples = (wav.length - 44) / 2
  if (samples < RATE / 4) return 'no_speech'

  // Discard silence, DC, isolated clicks and sustained high-frequency noise
  // locally. Only ASR may supply the words that appear in the response.
  const frame = RATE / 50
  let energy = 0
  let active = 0
  for (let start = 0; start < samples; start += frame) {
    const end = Math.min(start + frame, samples)
    const count = end - start
    let sum = 0, square = 0, crossings = 0, previous = 0
    for (let i = start; i < end; i++) {
      const sample = wav.readInt16LE(44 + 2 * i) / 32768
      sum += sample
      square += sample * sample
      if (i !== start && (previous < 0) !== (sample < 0)) crossings++
      previous = sample
    }
    const ac = Math.max(0, square - sum * sum / count)
    energy += ac
    if (ac >= count * 0.005 ** 2 && crossings > 0 && crossings < count * 0.38) active += count
  }
  const rms = Math.sqrt(energy / samples)
  return rms < 0.005 || active < frame * 3 ? 'no_speech' : rms
}

function failureOf(error: unknown): Failure {
  const message = error instanceof Error ? error.message : ''
  if (/HTTP 402|insufficient[_ -]?(quota|balance)|quota[_ -]?(exceeded|exhausted)/i.test(message)) return 'quota'
  if (/HTTP (401|403)/.test(message)) return 'permission'
  if (/HTTP 429/.test(message)) return 'rate_limit'
  if (/HTTP (408|504)|timeout|ETIMEDOUT/i.test(message)) return 'timeout'
  return 'unavailable'
}

// The avatar and the coach socket have already been released. Own the entire
// upload and one ASR call here, with no session history, replay or retries.
export function createRehearsalHandler(): express.RequestHandler {
  const readWav = express.raw({ type: 'audio/wav', inflate: false, limit: MAX_BYTES })
  let busy = false
  return (req, res) => {
    const fail = (code: Failure) => {
      const [status, error] = errors[code]
      if (!req.complete) res.set('Connection', 'close')
      res.status(status).json({ code, error })
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'audio/wav' ||
        (req.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') return fail('format')
    if (Number(req.headers['content-length']) > MAX_BYTES) return fail('too_long')
    if (busy) return fail('busy')
    const apiKey = credential('DASHSCOPE_API_KEY')
    const primary = getModelPlan().asr.find(c => c.provider === 'dashscope' && c.enabled)
    if (!apiKey || !primary) return fail('config')
    try { getDashScopeHost() } catch { return fail('config') }

    busy = true
    const task = new AbortController()
    const release = () => {
      if (task.signal.aborted) return
      clearTimeout(deadline)
      req.off('aborted', release)
      res.off('close', release)
      busy = false
      task.abort()
    }
    const deadline = setTimeout(() => {
      release()
      if (!res.destroyed && !res.headersSent) fail('timeout')
    }, 8000)
    req.once('aborted', release)
    res.once('close', release)
    readWav(req, res, async error => {
      if (task.signal.aborted) return
      try {
        if (error) return fail(error.type === 'entity.too.large' ? 'too_long' : 'invalid_audio')
        const rms = inspect(req.body)
        if (typeof rms !== 'number') return fail(rms)
        const raw = await transcribeViaDashScopeDirect(req.body, apiKey, task.signal, primary.model)
        if (task.signal.aborted || res.destroyed) return
        if (raw.includes(apiKey)) return fail('unavailable')
        const text = isValidHeardSpeech(raw, rms)
        const label = text.replace(/[\s().!?,-]+/g, '').toLowerCase()
        if (!/[\p{L}\p{N}]/u.test(text) ||
            /^(?:nospeech|backgroundnoise|music|silence|noise|inaudible|unintelligible)$/.test(label)) {
          return fail('no_speech')
        }
        res.json({ text })
      } catch (e) {
        if (!task.signal.aborted && !res.destroyed && !res.headersSent) fail(failureOf(e))
      } finally {
        release()
      }
    })
  }
}
