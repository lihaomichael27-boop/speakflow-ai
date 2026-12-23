import { cleanSpokenText, isValidHeardSpeech } from './speech.js'
import { SCENARIOS, type CoachScenario } from './scenarios.js'
export type { CoachScenario } from './scenarios.js'
import { TurnTiming } from './turnTiming.js'
import { characters as CHARACTERS, coachPrompt } from './coaches.js'
import { createLocalServer } from './localApi.js'
import { getEnvConfig } from './config.js'
import { getModelPlan } from './models.js'
import { localPorts } from './ports.js'
import dotenv from 'dotenv'
import { WebSocket } from 'ws'
import { MPEGDecoder } from 'mpg123-decoder'
import {
  transcribeViaDashScopeDirect,
  streamDashScopeLlmDirect,
  streamCosyVoice24kDirect,
} from './dashscopeDirect.js'

const isOfflineTest = process.env.SPEAKFLOW_TEST === '1'
if (!isOfflineTest) dotenv.config()
const traceEnabled = process.env.SPEAKFLOW_DEBUG === '1'
const SAMPLE_RATE = 24000
const GEMINI_HOST = ['https:', '', 'generativelanguage.googleapis.com', 'v1beta'].join('/')
const FAST_HTTP_TTS_HOST = ['https:', '', 'translate.googleapis.com', 'translate_tts'].join('/')

export type FailureKind = 'cancelled' | 'timeout' | 'permission' | 'quota' | 'rate_limit' |
  'network' | 'unavailable' | 'invalid' | 'empty' | 'partial' | 'missing_key' | 'cooldown'

export interface AttemptEvent {
  stage: 'asr' | 'llm' | 'tts'
  model: string
  status: 'start' | 'success' | 'failed' | 'skipped'
  reason?: FailureKind
  fallback: boolean
}

type Observer = (event: AttemptEvent) => void

class ServiceFailure extends Error {
  constructor(readonly kind: FailureKind) { super(kind) }
}

export function classifyFailure(error: unknown, signal?: AbortSignal): FailureKind {
  if (signal?.aborted) {
    return /timeout|deadline|budget/i.test(String(signal.reason)) ? 'timeout' : 'cancelled'
  }
  if (error instanceof ServiceFailure) return error.kind
  const detail = String(error)
  if (/timeout|timed out|ETIMEDOUT/i.test(detail)) return 'timeout'
  if (/AbortError|^Error: ABORTED$|^ABORTED$/i.test(detail)) return 'cancelled'
  if (/quota|unpurchase|insufficient|balance|arrears|overdue|billing|\b402\b/i.test(detail)) return 'quota'
  if (/\b429\b|throttl|rate.?limit|too many requests/i.test(detail)) return 'rate_limit'
  if (/\b(401|403)\b|accessdenied|permission|unauthorized/i.test(detail)) return 'permission'
  if (/\b5\d\d\b|unavailable/i.test(detail)) return 'unavailable'
  if (/empty|0 samples/i.test(detail)) return 'empty'
  if (/\b4\d\d\b|invalid|SyntaxError|truncated/i.test(detail)) return 'invalid'
  return 'network'
}

// Only a single stage/model cools down. Transient network failures never
// disable the next turn, and a TTS access error cannot affect ASR or LLM.
const cooldowns = new Map<string, number>()
type Stage = AttemptEvent['stage']
type ModelChoice = ReturnType<typeof getModelPlan>['llm'][number]
interface Candidate<T> extends ModelChoice {
  timeoutMs: number
  run: (signal: AbortSignal) => Promise<T>
}

async function tryCandidates<T>(
  stage: Stage,
  candidates: Candidate<T>[],
  parent: AbortSignal,
  observe?: Observer,
  committed: () => boolean = () => false,
  fallback = false,
): Promise<T> {
  let previous: FailureKind | undefined
  for (const candidate of candidates) {
    if (parent.aborted) throw new ServiceFailure(classifyFailure(null, parent))
    const { model } = candidate
    const slot = stage + ':' + candidate.provider + ':' + model
    const event = (status: AttemptEvent['status'], reason?: FailureKind) =>
      observe?.({ stage, model, status, reason, fallback: fallback || candidate.fallback })
    const cooling = (cooldowns.get(slot) || 0) > performance.now()
    if (!candidate.enabled || cooling) {
      event('skipped', cooling ? 'cooldown' : 'missing_key')
      if (cooling) previous ??= 'cooldown'
      continue
    }
    const task = new AbortController()
    const expire = setTimeout(() => task.abort('timeout'), candidate.timeoutMs)
    const stop = () => task.abort(parent.reason)
    parent.addEventListener('abort', stop, { once: true })
    const aborted = new Promise<never>((_, reject) => {
      task.signal.addEventListener('abort', () => reject(new ServiceFailure(classifyFailure(null, task.signal))), { once: true })
    })
    try {
      event('start')
      const result = await Promise.race([candidate.run(task.signal), aborted])
      if (task.signal.aborted) throw new ServiceFailure(classifyFailure(null, task.signal))
      // Silence is terminal for this recording, never a reason to send the
      // same WAV to another provider or count a successful transcription.
      if (stage === 'asr' && result === '') event('failed', 'empty')
      else event('success')
      return result
    } catch (error) {
      const reason = classifyFailure(error, task.signal)
      event('failed', reason)
      if (parent.aborted || reason === 'cancelled') throw new ServiceFailure(reason)
      if (['permission', 'quota', 'rate_limit'].includes(reason)) {
        cooldowns.set(slot, performance.now() + (reason === 'rate_limit' ? 60_000 : 15_000))
      }
      if (committed()) throw new ServiceFailure('partial')
      previous = reason
    } finally {
      clearTimeout(expire)
      parent.removeEventListener('abort', stop)
      task.abort('settled') // Reject any late callbacks from this attempt.
    }
  }
  throw new ServiceFailure(previous || 'missing_key')
}

// Process MP3 decoding jobs serially because the decoder owns shared WASM state.

let sharedMpegDecoder: MPEGDecoder | null = null
let decoderChain: Promise<unknown> = Promise.resolve()

async function decodeMp3To24kPcm16(mp3Buffer: Buffer): Promise<Buffer> {
  const job = decoderChain.then(async () => {
    if (!sharedMpegDecoder) {
      const dec = new MPEGDecoder()
      await dec.ready
      sharedMpegDecoder = dec
    } else {
      await sharedMpegDecoder.reset()
    }
    const { channelData, samplesDecoded, sampleRate } = sharedMpegDecoder.decode(new Uint8Array(mp3Buffer))
    if (!samplesDecoded || channelData.length === 0) {
      throw new Error('MP3 decoded 0 samples')
    }
    const mono = channelData[0]
    let samples = mono
    if (sampleRate !== SAMPLE_RATE) {
      const outLen = Math.max(1, Math.round((mono.length * SAMPLE_RATE) / sampleRate))
      samples = new Float32Array(outLen)
      const ratio = (mono.length - 1) / Math.max(1, outLen - 1)
      for (let i = 0; i < outLen; i += 1) {
        const pos = i * ratio
        const idx = Math.floor(pos)
        const next = Math.min(idx + 1, mono.length - 1)
        const frac = pos - idx
        samples[i] = mono[idx] * (1 - frac) + mono[next] * frac
      }
    }
    const pcmBuf = Buffer.allocUnsafe(samples.length * 2)
    for (let i = 0; i < samples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, samples[i]))
      pcmBuf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), i * 2)
    }
    return pcmBuf
  })
  decoderChain = job.catch(() => {})
  return job
}

function stripWavHeaderIfPresent(buf: Buffer): Buffer {
  if (buf.length >= 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let offset = 12
    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', offset, offset + 4)
      const chunkSize = buf.readUInt32LE(offset + 4)
      if (chunkId === 'data') {
        return buf.subarray(offset + 8, Math.min(offset + 8 + chunkSize, buf.length))
      }
      offset += 8 + chunkSize + (chunkSize % 2)
    }
    return buf.subarray(44)
  }
  return buf
}

function sliceAligned24kFrames(pcm: Buffer, frameBytes = 12288): Buffer[] {
  const slices: Buffer[] = []
  for (let off = 0; off < pcm.length; off += frameBytes) {
    let s = pcm.subarray(off, Math.min(off + frameBytes, pcm.length))
    if (s.length % 2 !== 0) s = s.subarray(0, s.length - 1)
    if (s.length > 0) slices.push(Buffer.from(s))
  }
  return slices
}

// Translate TTS downloads full MP3 segments, decodes them and sends aligned PCM.
async function synthesizeFastHttp24k(text: string, isMale: boolean, signal: AbortSignal): Promise<Buffer[]> {
  // Split if over 185 chars so translate_tts never rejects long text
  const segments = text.length <= 185 ? [text] : (text.match(/.{1,180}(?:[.?!,; ]|$)/g) || [text])
  const tl = isMale ? 'en-GB' : 'en-US'
  const allSlices: Buffer[] = []

  for (const seg of segments) {
    if (signal.aborted) throw new Error('ABORTED')
    const q = seg.trim()
    if (!q) continue
    const url = `${FAST_HTTP_TTS_HOST}?ie=UTF-8&client=gtx&tl=${tl}&q=${encodeURIComponent(q)}`
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      redirect: 'error',
      signal,
    })
    if (!resp.ok) {
      throw new Error(`Fast HTTP TTS status ${resp.status}`)
    }
    const mp3Buf = Buffer.from(await resp.arrayBuffer())
    if (signal.aborted) throw new Error('ABORTED')
    const pcm24k = await decodeMp3To24kPcm16(mp3Buf)
    allSlices.push(...sliceAligned24kFrames(pcm24k))
  }
  return allSlices
}

// Stream Gemini and independent DeepSeek SSE without retaining response bodies
// or letting partial JSON/Unicode chunks be mistaken for complete text.
async function readSse(
  url: string, request: unknown, signal: AbortSignal,
  consume: (data: any) => void, headers: Record<string, string> = {},
) {
  if (signal.aborted) throw new Error('ABORTED')
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(request), signal,
  })
  if (!response.ok || !response.body) {
    const detail = (await response.text()).slice(0, 512)
    throw new ServiceFailure(classifyFailure(`HTTP ${response.status} ${detail}`))
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      const lines = (pending + decoder.decode(value, { stream: !done })).split('\n')
      pending = done ? '' : lines.pop() || ''
      for (const raw of lines) {
        if (signal.aborted) throw new Error('ABORTED')
        const line = raw.trim()
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        const obj = JSON.parse(data)
        if (obj.error) throw new ServiceFailure(classifyFailure(JSON.stringify(obj.error)))
        if (obj.candidates?.[0]?.finishReason === 'MAX_TOKENS' || obj.choices?.[0]?.finish_reason === 'length') {
          throw new ServiceFailure('invalid')
        }
        consume(obj)
      }
      if (done) break
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function geminiUrl(model: string) {
  return `${GEMINI_HOST}/models/${model}:streamGenerateContent?alt=sse`
}

export async function streamSentencePcm24k(
  rawText: string, isMale: boolean, signal: AbortSignal,
  onChunk: (chunk: Buffer, engineLabel: string) => void,
  streamTts = streamCosyVoice24kDirect,
  onAttempt?: Observer,
  allowedEngine?: string,
): Promise<{ totalBytes: number; engineLabel: string }> {
  const text = cleanSpokenText(rawText)
  if (!text) throw new ServiceFailure('empty')
  const cfg = getEnvConfig()
  const { tts } = getModelPlan()
  const voice = isMale ? 'Puck' : 'Aoede'
  let totalBytes = 0
  const choices: Candidate<{ totalBytes: number; engineLabel: string }>[] = []
  function add(choice: ModelChoice, name: string, timeoutMs: number,
    synthesize: (child: AbortSignal, emit: (data: Buffer) => void) => Promise<void>) {
    const engineLabel = choice.model + ':' + name
    if (allowedEngine && allowedEngine !== engineLabel) return
    choices.push({
      ...choice, timeoutMs,
      run: async (child) => {
        await synthesize(child, (chunk) => {
          if (child.aborted || !chunk.length) return
          if (chunk.length % 2 !== 0) throw new ServiceFailure('invalid')
          totalBytes += chunk.length
          onChunk(chunk, engineLabel)
        })
        if (!totalBytes) throw new ServiceFailure('empty')
        return { totalBytes, engineLabel }
      },
    })
  }
  for (const choice of tts) {
    const { model, provider } = choice
    if (provider === 'dashscope') {
      add(choice, isMale ? 'longanyang' : 'loongava_v3', 15_000, async (child, emit) => {
        await streamTts(text, isMale, cfg.dashscopeKey, child, emit, undefined, model)
      })
    } else if (provider === 'translate') {
      add(choice, isMale ? 'en-GB' : 'en-US', 5000, async (child, emit) => {
        for (const chunk of await synthesizeFastHttp24k(text, isMale, child)) emit(chunk)
      })
    } else if (provider === 'gemini') {
      add(choice, voice, 6500, async (child, emit) => {
        let carry: Buffer | undefined
        let first = true
        await readSse(geminiUrl(model), {
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }, child, (obj) => {
          for (const part of obj.candidates?.[0]?.content?.parts ?? []) {
            if (!part.inlineData?.data) continue
            let bytes: Buffer = Buffer.from(part.inlineData.data, 'base64')
            if (first) bytes = stripWavHeaderIfPresent(bytes)
            first = false
            if (carry) bytes = Buffer.concat([carry, bytes])
            const remaining = bytes.length % 2
            carry = remaining ? bytes.subarray(-1) : undefined
            emit(bytes.subarray(0, bytes.length - remaining))
          }
        }, { 'x-goog-api-key': cfg.geminiKey })
        if (carry) throw new ServiceFailure('invalid')
      })
    }
  }
  if (!choices.length) throw new ServiceFailure('unavailable')
  return tryCandidates('tts', choices, signal, onAttempt, () => totalBytes > 0)
}

const greetingAudioCache = new Map<string, { chunks: Buffer[]; engineLabel: string }>()

export async function getOrSynthesizeGreeting(
  scenario: CoachScenario, isMale: boolean, signal: AbortSignal,
  streamTts = streamCosyVoice24kDirect, onAttempt?: Observer, onFirstPcm?: () => void,
) {
  if (signal.aborted) throw new Error('ABORTED')
  const key = JSON.stringify([scenario.id, scenario.greeting, isMale, getModelPlan().tts])
  const cached = greetingAudioCache.get(key)
  if (cached) return { ...cached, cached: true }
  const chunks: Buffer[] = []
  const result = await streamSentencePcm24k(scenario.greeting, isMale, signal, (chunk) => {
    if (!chunks.length) onFirstPcm?.()
    chunks.push(chunk)
  }, streamTts, onAttempt)
  if (signal.aborted) throw new Error('ABORTED')
  const audio = { chunks, engineLabel: result.engineLabel }
  greetingAudioCache.set(key, audio)
  return { ...audio, cached: false }
}

/**
 * Inspect duration and RMS before uploading the WAV.
 */
function inspectWavEnergy(wavBuf: Buffer): { durationSec: number; rms: number; sampleRate: number } {
  const sampleRate =
    wavBuf.length >= 28 && wavBuf.toString('ascii', 0, 4) === 'RIFF'
      ? wavBuf.readUInt32LE(24) || 16000
      : 16000
  const pcm = stripWavHeaderIfPresent(wavBuf)
  const samples = Math.floor(pcm.length / 2)
  if (samples === 0) return { durationSec: 0, rms: 0, sampleRate }
  let sumSq = 0
  for (let i = 0; i < samples; i += 1) {
    const v = pcm.readInt16LE(i * 2) / 32768
    sumSq += v * v
  }
  return {
    durationSec: samples / sampleRate,
    rms: Math.sqrt(sumSq / samples),
    sampleRate,
  }
}

interface GeminiTurn {
  role: 'user' | 'model'
  text: string
}

const DEEPSEEK_URL = ['https:', '', 'api.deepseek.com', 'chat/completions'].join('/')

interface ReplyOptions {
  systemPrompt: string
  history: GeminiTurn[]
  signal: AbortSignal
  input: string | Buffer
  rms?: number
  transcribe?: typeof transcribeViaDashScopeDirect
  streamLLM?: typeof streamDashScopeLlmDirect
  onHeard: (text: string) => void
  onFirstToken: () => void
  onSentence: (sentence: string, index: number) => void
  onAttempt?: Observer
}

// One parser per HTTP request. In audio mode only actual REPLY content can
// trigger token timing or speech, even if either protocol label spans chunks.
async function streamExternalReply(
  model: string, key: string, signal: AbortSignal,
  request: ReplyOptions, input: Buffer | string, directDeepSeek: boolean,
) {
  const { onHeard, onFirstToken, onSentence } = request
  const history = request.history.slice(-24)
  const audio = Buffer.isBuffer(input)
  let prefix = ''
  let heard = !audio
  let replyStarted = !audio
  let valid = !audio
  let pending = ''
  let full = ''
  let index = 0
  function acceptHeard(line: string) {
    if (!/^HEARD:/i.test(line)) throw new ServiceFailure('invalid')
    heard = true
    const transcript = isValidHeardSpeech(line, request.rms ?? 0)
    if (!transcript) return
    valid = true
    onHeard(transcript)
  }
  function delta(piece: string) {
    if (signal.aborted || !piece) return
    if (!replyStarted) {
      prefix += piece
      if (!heard) {
        const delimiter = /\r?\n|[ \t]+(?=REPLY:)/i.exec(prefix.trimStart())
        if (!delimiter) return
        prefix = prefix.trimStart()
        acceptHeard(prefix.slice(0, delimiter.index).trim())
        prefix = prefix.slice(delimiter.index + delimiter[0].length)
      }
      const marker = /^\s*REPLY:/i.exec(prefix)
      if (!marker) return
      replyStarted = true
      piece = prefix.slice(marker[0].length)
      prefix = ''
    }
    if (!valid || (!full && !piece.trim())) return
    if (!full) onFirstToken()
    full += piece
    pending += piece
    while (pending) {
      const match = pending.match(/^(.{10,}?[.?!;])\s+(.*)$/s)
      if (!match) break
      pending = match[2]
      const sentence = cleanSpokenText(match[1])
      if (sentence) onSentence(sentence, index++)
    }
  }
  if (directDeepSeek) {
    await readSse(DEEPSEEK_URL, {
      model, temperature: 0.55, max_tokens: 110, stream: true,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...history.map(h => ({ role: h.role === 'model' ? 'assistant' : 'user', content: h.text })),
        { role: 'user', content: input },
      ],
    }, signal, obj => delta(obj.choices?.[0]?.delta?.content), { Authorization: `Bearer ${key}` })
  } else {
    const protocol = audio ? `
Return exactly two lines. Transcribe verbatim on the first line and answer on the second:
HEARD: <user's exact words>
REPLY: <your brief spoken coaching response>
For silence, background noise or unintelligible speech, output HEARD: [NO_SPEECH] and an empty REPLY: line.` : ''
    const parts = audio
      ? [{ inlineData: { mimeType: 'audio/wav', data: input.toString('base64') } }]
      : [{ text: input }]
    await readSse(geminiUrl(model), {
      systemInstruction: { parts: [{ text: request.systemPrompt + protocol }] },
      contents: [...history.map(h => ({ role: h.role, parts: [{ text: h.text }] })), { role: 'user', parts }],
      generationConfig: {
        temperature: audio ? 0.45 : 0.55,
        maxOutputTokens: audio ? 512 : 105,
        thinkingConfig: { thinkingLevel: 'MINIMAL' },
      },
    }, signal, (obj) => {
      for (const part of obj.candidates?.[0]?.content?.parts ?? []) {
        if (!part.thought && typeof part.text === 'string') delta(part.text)
      }
    }, { 'x-goog-api-key': key })
  }
  if (!heard) acceptHeard(prefix.trim())
  if (!valid) return ''
  const rest = cleanSpokenText(pending)
  if (rest) onSentence(rest, index)
  if (!cleanSpokenText(full)) throw new ServiceFailure('empty')
  return cleanSpokenText(full)
}

export async function runCoachReply(options: ReplyOptions): Promise<string> {
  const { input, signal, onAttempt, systemPrompt, history,
    transcribe = transcribeViaDashScopeDirect, streamLLM = streamDashScopeLlmDirect } = options
  if (signal.aborted) throw new ServiceFailure(classifyFailure(null, signal))
  const cfg = getEnvConfig()
  const { asr, llm, primaryOnly } = getModelPlan()
  const gemini = asr.filter(choice => choice.provider === 'gemini')
  let text = typeof input === 'string' ? input.trim() : ''
  let hasOutput = false
  const opened = () => hasOutput
  const attemptedGemini = new Set<string>()
  const callbacks = (child: AbortSignal): ReplyOptions => ({
    ...options,
    onHeard: (heard) => {
      if (child.aborted || text) return
      text = heard
      options.onHeard(heard)
    },
    onFirstToken: () => {
      if (child.aborted || hasOutput) return
      hasOutput = true
      options.onFirstToken()
    },
    onSentence: (sentence, index) => {
      if (child.aborted || !sentence.trim()) return
      hasOutput = true
      options.onSentence(sentence, index)
    },
  })

  if (Buffer.isBuffer(input)) {
    try {
      const direct = asr.find(choice => choice.provider === 'dashscope')
      if (!direct) throw new ServiceFailure('invalid')
      const heard = await tryCandidates('asr', [{
        ...direct, timeoutMs: 6500,
        run: async child => isValidHeardSpeech(
          await transcribe(input, cfg.dashscopeKey, child, direct.model), options.rms ?? 0,
        ),
      }], signal, onAttempt)
      if (signal.aborted) throw new ServiceFailure(classifyFailure(null, signal))
      text = heard
      if (!text) return ''
      options.onHeard(text)
    } catch (error) {
      if (signal.aborted || primaryOnly || text || classifyFailure(error) === 'cancelled') throw error
      if (!gemini.some(c => c.enabled)) {
        for (const c of gemini) {
          onAttempt?.({ stage: 'asr', model: c.model, status: 'skipped', reason: 'missing_key', fallback: c.fallback })
        }
        throw error
      }
      // Gemini receives the WAV only when there is no transcript. Feedback
      // after HEARD reuses text, even if this response subsequently breaks.
      const combined: Observer = event => {
        if (!text || event.status === 'start') onAttempt?.(event)
        if (event.status !== 'success' || text) {
          const selected = llm.find(c => c.provider === 'gemini' && c.model === event.model)
          onAttempt?.({ ...event, stage: 'llm', fallback: event.fallback || !!selected?.fallback })
        }
      }
      try {
        return await tryCandidates('asr', gemini.map(choice => ({
          ...choice, timeoutMs: 9000,
          run: async (child: AbortSignal) => {
            const { model, fallback } = choice
            attemptedGemini.add(model)
            const handlers = callbacks(child)
            const accept = handlers.onHeard
            handlers.onHeard = heard => {
              accept(heard)
              if (!child.aborted) onAttempt?.({ stage: 'asr', model, status: 'success', fallback })
            }
            return streamExternalReply(model, cfg.geminiKey, child, handlers, input, false)
          },
        })), signal, combined, () => !!text || opened())
      } catch (fallbackError) {
        if (!text || opened() || signal.aborted || classifyFailure(fallbackError) === 'cancelled') throw fallbackError
      }
    }
  }
  if (!text) return ''

  // The candidate list is built once for both transcribed and typed text.
  const candidates: Candidate<string>[] = []
  for (const choice of llm) {
    const { provider, model } = choice
    if (provider === 'gemini' && attemptedGemini.has(model)) continue
    candidates.push({
      ...choice, timeoutMs: 6500,
      run: async child => {
        const handlers = callbacks(child)
        if (provider === 'dashscope') {
          const result = await streamLLM(systemPrompt, history, text, cfg.dashscopeKey, model,
            child, handlers.onFirstToken, handlers.onSentence)
          if (!result.fullText.trim()) throw new ServiceFailure('empty')
          return result.fullText
        }
        const direct = provider === 'deepseek'
        return streamExternalReply(model, direct ? cfg.deepseekKey : cfg.geminiKey, child, handlers, text, direct)
      },
    })
  }
  return tryCandidates('llm', candidates, signal, onAttempt, opened, attemptedGemini.size > 0)
}

function publicCharacters() {
  const { spatiusAvatarId } = getEnvConfig()
  if (!spatiusAvatarId || CHARACTERS.some(c => c.id === spatiusAvatarId)) return CHARACTERS
  // Preserve the built-in choices when a user has their own AvatarKit asset.
  return [...CHARACTERS, { id: spatiusAvatarId, name: 'Coach', role: '自定义外教',
    style: '根据练习场景，提供自然的英语表达建议。', gender: 'female' as const }]
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload))
  }
}

type CoachServices = {
  transcribe: typeof transcribeViaDashScopeDirect
  streamLLM: typeof streamDashScopeLlmDirect
  streamTts: typeof streamCosyVoice24kDirect
  turnBudgetMs: number
}

interface CoachTurn {
  sessionId: string
  turnId: string
  controller: AbortController
  started: number
  chunksSent: number
  pendingReply: string | null
  deadline?: ReturnType<typeof setTimeout>
}

function traceTurn(turn: CoachTurn, event: string, detail?: Record<string, number>) {
  if (!traceEnabled) return
  console.debug('[coach]', {
    event,
    turnId: /^[a-f\d-]{36}$/i.test(turn.turnId) ? turn.turnId : undefined,
    elapsedMs: Math.round(performance.now() - turn.started),
    chunksSent: turn.chunksSent, ...detail,
  })
}

const failureLabels: Record<FailureKind, string> = {
  cancelled: '请求已取消', timeout: '等待时间过长，请重试', permission: '当前服务没有访问权限',
  quota: '服务额度不足，请检查免费额度', rate_limit: '请求过于频繁，请稍后再试',
  network: '网络连接中断', unavailable: '服务暂时不可用', invalid: '服务返回格式异常',
  empty: '服务没有返回有效内容', partial: '本轮生成中断', missing_key: '缺少可用服务配置',
  cooldown: '服务暂时不可用，请稍后再试',
}

export function handleCoachConnection(ws: WebSocket, services: Partial<CoachServices> = {}) {
  const { transcribe, streamLLM, streamTts, turnBudgetMs = 30_000 } = services
  let sessionId = ''
  let scenario = SCENARIOS[0]
  const characters = publicCharacters()
  let teacher = characters.find(c => c.id === getEnvConfig().spatiusAvatarId) || characters[0]
  let history: GeminiTurn[] = []
  let active: CoachTurn | null = null
  let replay: { id: string; text: string } | undefined
  const retiredSessions = new Set<string>()
  const seenTurns = new Set<string>()

  function cancel(reason: string) {
    const previous = active
    if (!previous) return
    active = null
    clearTimeout(previous.deadline)
    previous.pendingReply = null
    previous.controller.abort(reason)
    traceTurn(previous, reason)
  }

  sendJson(ws, { type: 'ready', sampleRate: SAMPLE_RATE })
  ws.on('close', () => cancel('socket_closed'))
  ws.on('error', () => cancel('socket_error'))

  ws.on('message', async (raw) => {
    const started = performance.now()
    let msg: any
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (ws.readyState !== WebSocket.OPEN || typeof msg?.sessionId !== 'string' || !msg.sessionId) return
    if (msg.type === 'configure') {
      if (retiredSessions.has(msg.sessionId)) return
      const next = SCENARIOS.find(s => s.id === msg.scenarioId)
      const character = msg.teacherId ? characters.find(c => c.id === msg.teacherId)
        : characters.find(c => c.gender === (msg.isMale ? 'male' : 'female'))
      if (!next || !character) return
      if (msg.sessionId === sessionId && (next !== scenario || character !== teacher)) return
      if (msg.sessionId !== sessionId) {
        cancel('reconfigured')
        if (sessionId) retiredSessions.add(sessionId)
        seenTurns.clear()
        history = []
        replay = undefined
        sessionId = msg.sessionId
        scenario = next
        teacher = character
      }
      sendJson(ws, { type: 'configured', sessionId, scenarioId: scenario.id, teacherId: teacher.id })
      return
    }

    const turnId = msg.turnId
    if (msg.sessionId !== sessionId || typeof turnId !== 'string' || !turnId) return
    if (msg.scenarioId != null && msg.scenarioId !== scenario.id) return
    if (msg.teacherId != null && msg.teacherId !== teacher.id) return
    if (msg.type === 'interrupt') {
      if (active?.turnId !== turnId) return
      cancel('user_barge_in')
      sendJson(ws, { type: 'interrupted', sessionId, turnId })
      return
    }
    if (msg.type === 'playback_end') {
      if (active?.turnId !== turnId || !active.pendingReply) return
      history.push({ role: 'model', text: active.pendingReply })
      traceTurn(active, 'playback_end')
      active = null
      return
    }
    if (!['greet', 'user_audio', 'user_text', 'replay'].includes(msg.type) || seenTurns.has(turnId)) return
    if (msg.type === 'user_text' && !String(msg.text || '').trim()) return
    const replayText = msg.type === 'replay' && replay && msg.sourceTurnId === replay.id ? replay.text : ''
    if (msg.type === 'replay' && !replayText) {
      sendJson(ws, { type: 'error', sessionId, turnId, message: '上一轮重播已失效' })
      return
    }
    cancel('superseded')
    seenTurns.add(turnId)
    replay = undefined
    const turn: CoachTurn = {
      sessionId, turnId, controller: new AbortController(), started, chunksSent: 0, pendingReply: null,
    }
    active = turn
    const { signal } = turn.controller
    const current = () => active === turn && turn.sessionId === sessionId && !signal.aborted && ws.readyState === WebSocket.OPEN
    const send = (payload: Record<string, unknown>) => {
      if (current()) sendJson(ws, { ...payload, sessionId: turn.sessionId, turnId })
    }
    const timing = new TurnTiming(started)
    const metrics = () => send({ type: 'metrics', ...timing.report() })
    const attempt = (event: AttemptEvent, index?: number) => {
      if (!current()) return
      timing.attempt(event, index)
      if (event.status === 'start' || event.status === 'failed') metrics()
    }
    const coach = scenario
    const selectedTeacher = teacher
    const male = selectedTeacher.gender === 'male'
    const jobs: { chunks: Buffer[]; done: boolean; engine?: string; text: string }[] = []
    // Later sentences can stream in parallel once the first PCM has selected
    // a voice. Before then, independent fallbacks could pick different voices.
    const waitingForVoice: (() => void)[] = []
    const context = history.slice(-24)
    let received = ''
    let generated = ''
    let failed = false
    let sentSentences = 0
    // Display-only offsets. Measure the ordered PCM16 mono stream, never
    // network latency or the order in which parallel TTS jobs finish.
    let sentBytes = 0
    const sentenceEnds: number[] = []
    const durationMs = () => sentBytes * 1000 / (SAMPLE_RATE * 2)
    const fail = (error: unknown) => {
      if (!current() || failed || turn.pendingReply) return
      failed = true
      const reason = classifyFailure(error, signal)
      const partial = turn.chunksSent > 0
      if (generated && msg.type !== 'greet') replay = { id: turnId, text: generated }
      timing.mark('serverEnded')
      metrics()
      send({
        type: 'error', reason, partial, canReplay: !!replay, sentSentences,
        caption: generated || jobs.map(job => job.text).join(' '), completeCaption: !!generated,
        message: failureLabels[reason] + (partial ? '，语音未播完' : ''),
      })
      cancel(reason)
    }
    turn.deadline = setTimeout(() => fail(new ServiceFailure('timeout')), turnBudgetMs)
    turn.deadline.unref()
    signal.addEventListener('abort', () => {
      jobs.length = 0
      waitingForVoice.length = 0
    }, { once: true })

    function sendAudio(chunk: Buffer, engine: string) {
      if (!current() || turn.pendingReply || !chunk.length) return
      if (chunk.length % 2 || (timing.ttsEngine && timing.ttsEngine !== engine)) {
        fail(new ServiceFailure('partial'))
        return
      }
      if (!turn.chunksSent) {
        timing.ttsEngine = engine
        for (const start of waitingForVoice.splice(0)) queueMicrotask(start)
        send({ type: 'status', state: 'speaking' })
        timing.mark('firstAudioSent')
        traceTurn(turn, 'first_audio_sent')
      }
      sentBytes += chunk.length
      turn.chunksSent++
      send({ type: 'audio', pcmBase64: chunk.toString('base64') })
      if (turn.chunksSent === 1) metrics()
    }
    function finish() {
      if (!current() || turn.pendingReply || !generated || sentSentences !== jobs.length) return
      if (!turn.chunksSent) return fail(new ServiceFailure('empty'))
      clearTimeout(turn.deadline)
      turn.pendingReply = generated
      timing.mark('serverEnded')
      metrics()
      // The greeting is a single cached/synthesized audio clip. If model
      // formatting has changed any boundary, only attest the total duration.
      let offset = 0
      const cues = jobs.length && jobs.map(j => j.text).join(' ') === generated
        ? jobs.map((job, i) => {
            offset += (i ? 1 : 0) + job.text.length
            return { end: offset, endMs: sentenceEnds[i] }
          })
        : [{ end: generated.length, endMs: durationMs() }]
      send({ type: 'turn_end', cues })
      traceTurn(turn, 'awaiting_playback')
    }
    // Synthesis may finish out of order. Only the front sentence can deliver PCM.
    function drain() {
      while (current() && sentSentences < jobs.length) {
        const job = jobs[sentSentences]
        if (!job.engine) return
        for (const chunk of job.chunks) sendAudio(chunk, job.engine)
        job.chunks.length = 0
        if (!job.done) return
        sentenceEnds.push(durationMs())
        sentSentences++
      }
      finish()
    }
    function queue(sentence: string) {
      if (!current() || turn.pendingReply || !sentence.trim()) return
      const index = jobs.length
      if (!index && !replayText) timing.mark('llmFirstSentence')
      const job: typeof jobs[number] = { chunks: [], done: false, text: sentence }
      jobs.push(job)
      function start() {
        if (!current()) return
        void streamSentencePcm24k(sentence, male, signal, (chunk, engine) => {
          if (!current() || job.done || !chunk.length) return
          if (!index) timing.mark('ttsFirstPcm')
          job.engine = engine
          job.chunks.push(chunk)
          drain()
        }, streamTts, e => attempt(e, index), timing.ttsEngine).then(() => {
          if (!current()) return
          job.done = true
          if (!job.engine) return fail(new ServiceFailure('empty'))
          drain()
        }).catch(fail)
      }
      if (index && !timing.ttsEngine) waitingForVoice.push(start)
      else start()
    }

    const confirmUser = (text: string) => {
      if (!current() || received || !text) return
      if (msg.type === 'user_audio') timing.mark('asrResult')
      received = text
      history.push({ role: 'user', text })
      send({ type: 'transcript', role: 'user', text })
      send({ type: 'status', state: 'thinking' })
      metrics()
    }
    traceTurn(turn, msg.type)
    try {
      if (msg.type === 'greet') {
        generated = coach.greeting
        send({ type: 'status', state: 'speaking' })
        send({ type: 'transcript', role: 'assistant', text: generated })
        const audio = await getOrSynthesizeGreeting(coach, male, signal, streamTts,
          attempt, () => timing.mark('ttsFirstPcm'))
        if (!current()) return
        timing.cached = audio.cached
        for (const chunk of audio.chunks) sendAudio(chunk, audio.engineLabel)
        finish()
        return
      }
      if (replayText) {
        generated = replayText
        send({ type: 'transcript', role: 'assistant', text: generated })
        queue(generated)
        return
      }
      const input = msg.type === 'user_audio' ? Buffer.from(msg.wavBase64 || '', 'base64') : String(msg.text).trim()
      let rms: number | undefined
      if (typeof input === 'string') confirmUser(input)
      else {
        const info = inspectWavEnergy(input)
        if (info.durationSec < 0.25 || info.rms < 0.005) {
          clearTimeout(turn.deadline)
          send({ type: 'noise_ignored' })
          active = null
          return
        }
        rms = info.rms
        send({ type: 'status', state: 'transcribing' })
      }
      const reply = await runCoachReply({
        input, rms, signal, history: context, transcribe, streamLLM,
        systemPrompt: coachPrompt(coach, selectedTeacher),
        onAttempt: attempt, onHeard: confirmUser,
        onFirstToken: () => { if (current()) timing.mark('llmFirstToken') },
        onSentence: queue,
      })
      if (!current()) return
      if (!received) {
        clearTimeout(turn.deadline)
        if (typeof input !== 'string') timing.mark('asrResult')
        metrics()
        send({ type: 'noise_ignored' })
        active = null
        return
      }
      if (!reply.trim()) throw new ServiceFailure('empty')
      generated = reply
      send({ type: 'transcript', role: 'assistant', text: generated })
      if (!jobs.length) queue(generated)
      finish()
    } catch (error) { fail(error) }
  })
}


export function createCoachServer(ports = localPorts(process.env)) {
  const entry = createLocalServer(ports, {
    characters: publicCharacters,
    sampleRate: SAMPLE_RATE,
    cachedGreetings: () => greetingAudioCache.size,
    scenarios: SCENARIOS.map(({ systemPrompt, ...details }) => details),
  })
  entry.wss.on('connection', ws => handleCoachConnection(ws))
  return entry
}

if (!isOfflineTest) {
  const fatal = () => {
    console.error('服务意外中止，请检查配置后重新启动。')
    process.exit(1)
  }
  process.on('unhandledRejection', fatal)
  process.on('uncaughtException', fatal)
  let ports: ReturnType<typeof localPorts>
  try {
    ports = localPorts(process.env)
  } catch {
    console.error('请设置有效且不同的 SERVER_PORT 和 WEB_PORT，取值范围为 1 至 65535。')
    process.exit(1)
  }
  const { server, wss } = createCoachServer(ports)
  const startupError = (e: NodeJS.ErrnoException) => {
    console.error(e.code === 'EADDRINUSE' ? '本机后端端口已被占用，请检查 SERVER_PORT。' : '本机对话服务启动失败。')
    process.exit(1)
  }
  server.on('error', startupError)
  wss.on('error', startupError)
  server.listen(ports.serverPort, '127.0.0.1', () => {
    console.log('SpeakFlow 本机服务已启动，后端端口 ' + ports.serverPort)
  })
}
