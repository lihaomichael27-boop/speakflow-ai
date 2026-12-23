// Deterministic transport and provider doubles. All network and .env access is blocked.
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import https from 'node:https'
import { after, beforeEach, mock, test } from 'node:test'
import dotenv from 'dotenv'
import { WebSocket } from 'ws'
import type { AttemptEvent } from '../server/index.js'

const blocked: string[] = []
function deny(name: string): never {
  blocked.push(name)
  throw new Error(name)
}
process.env.SPEAKFLOW_TEST = '1'
process.env.SPEAKFLOW_PRIMARY_ONLY = '0'
mock.method(net.Socket.prototype, 'connect', () => deny('network connection'))
mock.method(net.Server.prototype, 'listen', () => deny('server startup'))
mock.method(dotenv, 'config', () => deny('.env access'))
mock.method(https, 'request', () => deny('unexpected HTTPS'))
let outbound: { url: string; payload: string }[] = []
let responses: Response[] = []
mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
  outbound.push({ url, payload: String(init.body) })
  return responses.shift() ?? deny('unplanned fetch')
})
after(() => assert.deepEqual(blocked, []))

const { runCoachReply, streamSentencePcm24k, classifyFailure, getOrSynthesizeGreeting } = await import('../server/index.js')
const { streamCosyVoice24kDirect } = await import('../server/dashscopeDirect.js')
const { getInvalidModelFields, getModelSummary, getModelPlan } = await import('../server/models.js')
const preferred = 'deepseek-v4.1-flash'
const models = [preferred, 'qwen-plus', 'qwen3.8-flash']
const gemini = 'gemini-3.1-flash-lite'
type Inputs = Parameters<typeof runCoachReply>[0]
let events: AttemptEvent[]
let output: string[]
let control: AbortController
let options: Inputs
let virtualTime = 0
mock.method(performance, 'now', () => virtualTime)

beforeEach(() => {
  virtualTime += 120_000
  Object.assign(process.env, {
    DASHSCOPE_API_KEY: 'offline', DASHSCOPE_LLM_MODEL: preferred,
    DASHSCOPE_ASR_MODEL: 'qwen3-asr-flash', DASHSCOPE_TTS_MODEL: 'cosyvoice-v3-flash',
    GEMINI_TTS_MODEL: 'gemini-3.8-flash-tts', SPATIUS_API_KEY: '',
    GEMINI_API_KEY: 'offline', GEMINI_LLM_MODEL: gemini,
    DEEPSEEK_API_KEY: '', DEEPSEEK_MODEL: 'deepseek-chat', SPEAKFLOW_PRIMARY_ONLY: '0',
  })
  responses = []
  outbound = []
  output = []
  events = []
  control = new AbortController()
  options = {
    input: Buffer.from('offline-fixture'), history: [], systemPrompt: 'Practice.',
    signal: control.signal, rms: 0.1, transcribe: async () => 'A user statement.',
    onHeard: text => output.push('heard ' + text),
    onFirstToken: () => output.push('token'),
    onSentence: text => output.push(text),
    onAttempt: event => events.push(event),
    streamLLM: async () => { throw new Error('HTTP 503') },
  }
})
const started = (stage: AttemptEvent['stage']) => events
  .filter(e => e.stage === stage && e.status === 'start').map(e => e.model)
const sse = (...pieces: string[]) => new Response(pieces.map(text => 'data: ' +
  JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })).join('\n\n'))

test('public model choices match the configured order without duplicates or placeholder keys', () => {
  process.env.DASHSCOPE_LLM_MODEL = 'qwen-plus'
  process.env.GEMINI_LLM_MODEL = 'gemini-3.5-flash-lite'
  process.env.GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
  process.env.DEEPSEEK_API_KEY = 'your_deepseek_key'
  const config = getModelSummary()
  assert.deepEqual(config.candidateModels.llm, ['qwen-plus', preferred, 'qwen3.8-flash', 'gemini-3.5-flash-lite'])
  assert.deepEqual(config.candidateModels.tts, ['cosyvoice-v3-flash', 'Google-Translate', 'gemini-3.1-flash-tts-preview'])
  assert.deepEqual(config.preferredModels, { asr: 'qwen3-asr-flash', llm: 'qwen-plus', tts: 'cosyvoice-v3-flash' })
  process.env.DASHSCOPE_API_KEY = 'your_dashscope_key'
  assert.equal(getModelSummary().asrModel, 'gemini-3.5-flash-lite')
  assert.equal(getModelSummary().llmModel, 'gemini-3.5-flash-lite')
  assert.equal(getModelSummary().ttsModel, 'Google-Translate')
  process.env.SPEAKFLOW_PRIMARY_ONLY = '1'
  assert.deepEqual(getModelSummary().preferredModels, { asr: null, llm: null, tts: null })
})

test('invalid model variables are reported by field name and never reflected or called', () => {
  process.env.DASHSCOPE_TTS_MODEL = 'https://invalid.example/private'
  process.env.GEMINI_LLM_MODEL = 'gemini-fixture-private'
  process.env.SPATIUS_API_KEY = 'gemini-fixture-private'
  process.env.DEEPSEEK_MODEL = 'deepseek-Bearer-private'
  assert.deepEqual(getInvalidModelFields().sort(), ['DASHSCOPE_TTS_MODEL', 'DEEPSEEK_MODEL', 'GEMINI_LLM_MODEL'])
  assert.doesNotMatch(JSON.stringify([getModelPlan(), getModelSummary()]), /private|offline/)
})

test('custom ASR and LLM names reach their adapters without silently changing candidates', async () => {
  process.env.DASHSCOPE_ASR_MODEL = 'qwen3-asr-flash-2025-09-08'
  process.env.DASHSCOPE_LLM_MODEL = 'qwen-plus'
  const called: (string | undefined)[] = []
  options.transcribe = async (_wav, _key, _signal, model) => { called.push(model); return 'Input.' }
  options.streamLLM = async (_prompt, _history, _text, _key, model, _signal, first, sentence) => {
    called.push(model)
    first(model)
    sentence('Fixture.', 0)
    return { fullText: 'Fixture.', modelUsed: model }
  }
  await runCoachReply(options)
  assert.deepEqual(called, ['qwen3-asr-flash-2025-09-08', 'qwen-plus'])
  assert.deepEqual(called, [getModelSummary().asrModel, getModelSummary().llmModel])
})

test('the configured CosyVoice name reaches run-task, matches the PCM label, and locks later sentences', async () => {
  process.env.DASHSCOPE_TTS_MODEL = 'cosyvoice-v3-plus'
  const sent: string[] = []
  const transport: typeof streamCosyVoice24kDirect = (text, male, key, signal, emit, _, model) => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      close() {},
      send(raw: string) {
        const { header, payload } = JSON.parse(raw)
        if (header.action !== 'run-task') return
        sent.push(payload.model)
        socket.emit('message', Buffer.from([1, 0]), true)
        socket.emit('message', Buffer.from(JSON.stringify({ header: { event: 'task-finished' } })), false)
      },
    })
    return streamCosyVoice24kDirect(text, male, key, signal, emit, () => socket as unknown as WebSocket, model)
  }
  const first = await speak(transport)
  await speak(transport, first.engineLabel)
  assert.deepEqual(sent, ['cosyvoice-v3-plus', 'cosyvoice-v3-plus'])
  assert.equal(first.engineLabel, getModelSummary().ttsModel + ':loongava_v3')
  assert.deepEqual(started('tts'), sent)
  process.env.DASHSCOPE_TTS_MODEL = 'cosyvoice-v3-flash'
  await assert.rejects(speak(transport, first.engineLabel), /unavailable/)
  assert.equal(sent.length, 2)
})

test('a changed TTS preference never reuses the previous voice cache', async () => {
  const scene = { id: 'config-change', greeting: 'Fixture.' } as Parameters<typeof getOrSynthesizeGreeting>[0]
  const greet = () => getOrSynthesizeGreeting(scene, false, control.signal,
    async (_text, _male, _key, _signal, emit) => {
      emit(Buffer.alloc(2), 'fixture')
      return { totalBytes: 2, engineLabel: 'fixture' }
    })
  assert.equal((await greet()).cached, false)
  assert.equal((await greet()).cached, true)
  process.env.DASHSCOPE_TTS_MODEL = 'cosyvoice-v3-plus'
  const changed = await greet()
  assert.equal(changed.cached, false)
  assert.equal(changed.engineLabel, 'cosyvoice-v3-plus:loongava_v3')
})

test('custom Gemini voice fallback uses the requested model once and reuses its label', async () => {
  process.env.GEMINI_TTS_MODEL = 'gemini-3.1-flash-tts-preview'
  const audio = () => new Response('data: ' + JSON.stringify({
    candidates: [{ content: { parts: [{ inlineData: { data: 'AQI=' } }] } }],
  }))
  responses.push(new Response('', { status: 503 }), audio(), audio())
  const fail = async () => { throw new Error('HTTP 503') }
  const spoken = await speak(fail)
  await speak(fail, spoken.engineLabel)
  assert.deepEqual(started('tts'), ['cosyvoice-v3-flash', 'Google-Translate', 'gemini-3.1-flash-tts-preview', 'gemini-3.1-flash-tts-preview'])
  assert.equal(spoken.engineLabel, 'gemini-3.1-flash-tts-preview:Aoede')
  assert.ok(outbound.slice(1).every(call => call.url.includes('/gemini-3.1-flash-tts-preview:')))
})

test('503 on every primary candidate uses a transcript once and sends Gemini text only', async () => {
  responses.push(sse('A short answer.'))
  assert.equal(await runCoachReply(options), 'A short answer.')
  assert.deepEqual(started('asr'), ['qwen3-asr-flash'])
  assert.deepEqual(started('llm'), [...models, gemini])
  assert.equal(outbound.length, 1)
  assert.match(outbound[0].payload, /A user statement/)
  assert.doesNotMatch(outbound[0].payload, /inlineData|HEARD|REPLY/)
  assert.deepEqual(output, ['heard A user statement.', 'token', 'A short answer.'])
})

test('all candidates fail, including independent DeepSeek, without duplicate requests', async () => {
  process.env.DEEPSEEK_API_KEY = 'offline'
  responses.push(...[503, 503, 503].map(status => new Response('', { status })))
  await assert.rejects(runCoachReply(options), /unavailable/)
  assert.deepEqual(started('llm'), [...models, 'deepseek-chat', gemini, 'gemini-3.5-flash-lite'])
  assert.equal(outbound.length, 3)
  assert.equal(new Set(outbound.map(call => call.url)).size, 3)
  assert.deepEqual(output, ['heard A user statement.'])
})

test('no configured fallback key and no usable primary fail without fetch', async () => {
  process.env.GEMINI_API_KEY = ''
  await assert.rejects(runCoachReply(options), /unavailable/)
  assert.deepEqual(started('llm'), models)
  assert.equal(outbound.length, 0)
  assert.ok(events.some(e => e.status === 'skipped' && e.reason === 'missing_key'))
})

test('cancelled request cannot start another model, even if its adapter ignores the signal', async () => {
  options.streamLLM = async () => {
    control.abort('user_barge_in')
    return new Promise(() => {})
  }
  await assert.rejects(runCoachReply(options), /cancelled/)
  assert.deepEqual(started('llm'), [preferred])
  assert.equal(outbound.length, 0)
})

test('the per-attempt deadline suppresses late output and restores the next model', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  options.input = 'Typed.'
  let late: (() => void) | undefined
  options.streamLLM = async (_prompt, _history, _text, _key, model, _signal, first, sentence) => {
    if (model === preferred) {
      late = () => { first(model); sentence('Late.', 0) }
      return new Promise(() => {})
    }
    first(model)
    sentence('Recovered.', 0)
    return { fullText: 'Recovered.', modelUsed: model }
  }
  const result = runCoachReply(options)
  t.mock.timers.tick(6501)
  assert.equal(await result, 'Recovered.')
  late?.()
  assert.deepEqual(output, ['token', 'Recovered.'])
  assert.ok(events.some(e => e.status === 'failed' && e.reason === 'timeout'))
  assert.deepEqual(started('llm'), models.slice(0, 2))
})

for (const [failure, reason] of [
  ['HTTP 401', 'permission'], ['HTTP 403 AccessDenied', 'permission'],
  ['HTTP 403 InsufficientQuota', 'quota'], ['HTTP 429', 'rate_limit'],
  ['HTTP 503', 'unavailable'], ['ECONNRESET', 'network'], ['ETIMEDOUT', 'timeout'],
]) {
  test(failure + ' classifies correctly, falls back once and leaves ASR available', async () => {
    options.streamLLM = async (_prompt, _history, _text, _key, model, _signal, first, sentence) => {
      if (model === preferred) throw new Error(failure)
      first(model)
      sentence('Recovered.', 0)
      return { fullText: 'Recovered.', modelUsed: model }
    }
    assert.equal(await runCoachReply(options), 'Recovered.')
    assert.deepEqual(started('llm'), models.slice(0, 2))
    assert.ok(events.some(e => e.status === 'failed' && e.reason === reason))
    events = []
    await runCoachReply(options)
    assert.deepEqual(started('asr'), ['qwen3-asr-flash'])
    const cooled = ['permission', 'quota', 'rate_limit'].includes(reason)
    assert.deepEqual(started('llm'), cooled ? ['qwen-plus'] : models.slice(0, 2))
    virtualTime += 61_000
    events = []
    await runCoachReply(options)
    assert.deepEqual(started('llm'), models.slice(0, 2))
  })
}

test('LLM failure after a sentence never starts a second answer', async () => {
  options.streamLLM = async (_prompt, _history, _text, _key, model, _signal, first, sentence) => {
    first(model)
    sentence('First sentence.', 0)
    throw new Error('socket closed')
  }
  await assert.rejects(runCoachReply(options), /partial/)
  assert.deepEqual(started('llm'), [preferred])
  assert.deepEqual(output, ['heard A user statement.', 'token', 'First sentence.'])
})

test('Gemini audio protocol handles split markers and only times REPLY text', async () => {
  options.transcribe = async () => { throw new Error('HTTP 503') }
  responses.push(sse('HEA', 'RD: A statement.\r', '\nRE', 'PLY', ': ', 'A response.'))
  assert.equal(await runCoachReply(options), 'A response.')
  assert.deepEqual(output, ['heard A statement.', 'token', 'A response.'])
  assert.match(outbound[0].payload, /inlineData/)
  assert.deepEqual(started('asr'), ['qwen3-asr-flash', gemini])
  assert.deepEqual(started('llm'), [gemini])
})

test('after HEARD with no answer, subsequent requests receive text only', async () => {
  options.transcribe = async () => { throw new Error('HTTP 503') }
  responses.push(sse('HEARD: Corrected name.\nREPLY: '), sse('Please continue.'))
  assert.equal(await runCoachReply(options), 'Please continue.')
  assert.equal(outbound.length, 2)
  assert.doesNotMatch(outbound[1].payload, /inlineData/)
  assert.match(outbound[1].payload, /Corrected name/)
  assert.deepEqual(output, ['heard Corrected name.', 'token', 'Please continue.'])
})

test('a completed HEARD line survives a stream break before the REPLY marker', async () => {
  options.transcribe = async () => { throw new Error('HTTP 503') }
  responses.push(sse('HEARD: Captured.\n'), sse('Go on.'))
  assert.equal(await runCoachReply(options), 'Go on.')
  assert.equal(outbound.length, 2)
  assert.doesNotMatch(outbound[1].payload, /inlineData/)
  assert.deepEqual(output, ['heard Captured.', 'token', 'Go on.'])
})

test('a real short utterance is accepted while either provider can reject noise', async () => {
  options.transcribe = async () => '[NO_SPEECH]'
  assert.equal(await runCoachReply(options), '')
  options.transcribe = async () => { throw new Error('HTTP 503') }
  responses.push(sse('HEARD: [NO_SPEECH]\nREPLY: '))
  assert.equal(await runCoachReply(options), '')
  assert.deepEqual(output, [])
  assert.equal(events.some(e => e.status === 'success'), false)
  options.transcribe = async () => 'Thank you.'
  responses.push(sse('You are welcome.'))
  assert.equal(await runCoachReply(options), 'You are welcome.')
  assert.deepEqual(output, ['heard Thank you.', 'token', 'You are welcome.'])
})

test('primary-only mode uses one configured model, no retries and no other providers', async () => {
  process.env.SPEAKFLOW_PRIMARY_ONLY = '1'
  process.env.DEEPSEEK_API_KEY = 'offline'
  process.env.DASHSCOPE_LLM_MODEL = 'qwen-plus'
  await assert.rejects(runCoachReply(options), /unavailable/)
  assert.deepEqual(started('llm'), ['qwen-plus'])
  options.transcribe = async () => { throw new Error('HTTP 503') }
  await assert.rejects(runCoachReply(options), /unavailable/)
  await assert.rejects(streamSentencePcm24k('Speak.', false, control.signal, () => {},
    async () => { throw new Error('HTTP 503') }, event => events.push(event)), /unavailable/)
  assert.deepEqual(started('tts'), ['cosyvoice-v3-flash'])
  assert.deepEqual(started('asr'), ['qwen3-asr-flash', 'qwen3-asr-flash'])
  assert.deepEqual(started('llm'), ['qwen-plus'])
  assert.equal(outbound.length, 0)
})

function speak(adapter: typeof streamCosyVoice24kDirect, allowed?: string) {
  return streamSentencePcm24k('One sentence.', false, control.signal, (chunk, engine) =>
    output.push(engine + ':' + chunk.length), adapter, event => events.push(event), allowed)
}

test('failed or empty first packet falls back once per engine, then uses valid PCM only', async () => {
  responses.push(new Response('', { status: 503 }), new Response('data: ' + JSON.stringify({
    candidates: [{ content: { parts: [{ inlineData: { data: 'AQI=' } }] } }],
  })))
  const result = await speak(async () => ({ totalBytes: 0, engineLabel: 'unused' }))
  assert.equal(result.totalBytes, 2)
  assert.deepEqual(started('tts'), ['cosyvoice-v3-flash', 'Google-Translate', 'gemini-3.8-flash-tts'])
  assert.deepEqual(output, ['gemini-3.8-flash-tts:Aoede:2'])
})

test('partial CosyVoice PCM cannot be replayed by a backup', async () => {
  await assert.rejects(speak(async (_text, _male, _key, _signal, emit) => {
    emit(Buffer.alloc(2), 'cosyvoice-v3-flash')
    throw new Error('closed')
  }), /partial/)
  assert.equal(output.length, 1)
  assert.deepEqual(started('tts'), ['cosyvoice-v3-flash'])
  assert.equal(outbound.length, 0)
})

test('second sentence locked to the first voice cannot switch engines after failure', async () => {
  const result = await speak(async (_text, _male, _key, _signal, emit) => {
    emit(Buffer.alloc(2), 'cosyvoice-v3-flash')
    return { totalBytes: 2, engineLabel: 'cosyvoice-v3-flash' }
  })
  await assert.rejects(speak(async () => { throw new Error('HTTP 503') }, result.engineLabel), /unavailable/)
  assert.deepEqual(started('tts'), ['cosyvoice-v3-flash', 'cosyvoice-v3-flash'])
  assert.equal(output.length, 1)
})

test('greeting cache records neither failed PCM nor a fictitious second TTS call', async () => {
  const scene = { id: 'fixture', greeting: 'Hello.' } as Parameters<typeof getOrSynthesizeGreeting>[0]
  let firstPcm = 0
  const greet = (fail: boolean) => getOrSynthesizeGreeting(scene, false, control.signal,
    async (_text, _male, _key, _signal, emit) => {
      emit(Buffer.alloc(2), 'cosyvoice-v3-flash')
      if (fail) throw new Error('closed')
      return { totalBytes: 2, engineLabel: 'cosyvoice-v3-flash' }
    }, event => events.push(event), () => firstPcm++)
  await assert.rejects(greet(true), /partial/)
  assert.equal((await greet(false)).cached, false)
  assert.equal((await greet(false)).cached, true)
  assert.equal(firstPcm, 2)
  assert.equal(started('tts').length, 2)
})

for (const event of ['close', 'task-failed', 'task-finished', 'timeout']) {
  test('CosyVoice releases a socket on ' + event + ' before PCM and ignores late data', async t => {
    if (event === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    let closed = false
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: () => {},
      close: () => { closed = true },
    })
    const result = streamCosyVoice24kDirect('Speak.', false, 'offline', control.signal,
      () => output.push('unexpected'), () => socket as unknown as WebSocket)
    if (event === 'close') socket.emit('close')
    else if (event === 'timeout') t.mock.timers.tick(3201)
    else socket.emit('message', Buffer.from(JSON.stringify({ header: { event } })), false)
    await assert.rejects(result, error => {
      const kind = event === 'task-finished' ? 'empty' : event === 'timeout' ? 'timeout' : 'network'
      return classifyFailure(error) === kind
    })
    socket.emit('message', Buffer.alloc(2), true)
    assert.equal(closed, true)
    assert.deepEqual(output, [])
  })
}
