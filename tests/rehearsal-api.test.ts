// Exercise the same-origin guard, WAV parser and real ASR adapter in memory.
// No app entry point or .env loading. Only an in-memory HTTPS mock sees audio.
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { after, beforeEach, mock, test } from 'node:test'
import { setTimeout as realTimer } from 'node:timers'
import { createLocalServer } from '../server/localApi.js'
import { encodeWavFromInt16Chunks } from '../src/utils/audioPipeline.js'

const ports = { webPort: 5178, serverPort: 8095 }
const host = '127.0.0.1:' + ports.webPort
const privateValue = 'offline-test-private-key'
const model = 'qwen3-asr-flash-2026-01-01'
const { server, wss } = createLocalServer(ports, {
  scenarios: [], characters: () => [], cachedGreetings: () => 0, sampleRate: 24_000,
})
const observed = new EventEmitter()
const calls: Upstream[] = []
let handle: (req: Upstream) => void

class Upstream extends EventEmitter {
  body = ''
  destroyed = false
  constructor(readonly options: https.RequestOptions, readonly respond: (res: EventEmitter) => void) {
    super()
  }
  setTimeout() {}
  write(text: string) { this.body += text }
  end() {
    calls.push(this)
    observed.emit('request', this)
    handle(this)
  }
  destroy(error: Error) {
    this.destroyed = true
    this.emit('error', error)
    this.emit('close')
  }
  reply(statusCode: number, data: unknown) {
    const res = Object.assign(new EventEmitter(), { statusCode })
    this.respond(res)
    res.emit('data', Buffer.from(JSON.stringify(data)))
    res.emit('end')
  }
  heard(content: string) { this.reply(200, { choices: [{ message: { content } }] }) }
}
mock.method(https, 'request', (options: https.RequestOptions, cb: (res: EventEmitter) => void) =>
  new Upstream(options, cb))
const other = mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected external request'))
const network = mock.method(Socket.prototype, 'connect', () => assert.fail('Unexpected socket connection'))
beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:SPATIUS_|DASHSCOPE_|DEEPSEEK_|GEMINI_|SPEAKFLOW_PRIMARY_ONLY)/.test(key)) delete process.env[key]
  }
  Object.assign(process.env, {
    DASHSCOPE_API_KEY: privateValue, DASHSCOPE_ASR_MODEL: model, GEMINI_API_KEY: 'offline-alternate',
  })
  calls.length = 0
  handle = req => req.heard('Thank you!')
})
after(() => {
  wss.close()
  assert.equal(other.mock.callCount(), 0)
  assert.equal(network.mock.callCount(), 0)
})

function wav(count = 6000, sample = (i: number) => 2200 * Math.sin(i * 0.1) + 850 * Math.sin(i * 0.2)) {
  const pcm = Int16Array.from({ length: count }, (_, i) => sample(i))
  return Buffer.from(encodeWavFromInt16Chunks([pcm]))
}
function post(body: Buffer, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Promise<{ status: number; data: any }>((resolve, reject) => {
    const out: Buffer[] = []
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, done) { out.push(Buffer.from(chunk)); done() },
    }) as Socket
    const req = new http.IncomingMessage(socket)
    req.url = '/api/rehearsal'
    req.method = 'POST'
    req.headers = { host, origin: 'http://' + host, 'content-type': 'audio/wav' }
    for (const [key, value] of Object.entries(headers)) req.headers[key.toLowerCase()] = value
    if (!req.headers['transfer-encoding']) req.headers['content-length'] = String(body.length)
    const res = new http.ServerResponse(req)
    res.assignSocket(socket)
    res.once('finish', () => {
      try {
        const raw = Buffer.concat(out).toString('utf8').split('\r\n\r\n')[1]
        assert.equal(res.getHeader('access-control-allow-origin'), undefined)
        assert.equal(res.getHeader('cache-control'), 'no-store')
        assert.ok(!raw.includes(privateValue))
        resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : null })
      } catch (e) { reject(e) }
      socket.destroy()
    })
    signal?.addEventListener('abort', () => {
      res.destroy()
      reject(signal.reason)
    }, { once: true })
    server.emit('request', req, res)
    req.push(body)
    req.complete = true
    req.push(null)
  })
}
async function expectError(body: Buffer, status: number, code: string, headers?: Record<string, string>) {
  const result = await post(body, headers)
  assert.equal(result.status, status)
  assert.equal(result.data.code, code)
  assert.equal(typeof result.data.error, 'string')
}

test('without Spatius, each valid recording sends only its real WAV to the primary ASR once', async () => {
  for (const count of [3000, 16 * 12000]) {
    const body = wav(count)
    assert.deepEqual(await post(body), { status: 200, data: { text: 'Thank you!' } })
    const call = calls.at(-1)!
    assert.equal(call.options.hostname, 'dashscope.aliyuncs.com')
    assert.equal(call.options.path, '/compatible-mode/v1/chat/completions')
    assert.deepEqual(JSON.parse(call.body), {
      model, messages: [{ role: 'user', content: [{
        type: 'input_audio', input_audio: { format: 'wav', data: 'data:audio/wav;base64,' + body.toString('base64') },
      }] }],
    })
  }
  assert.equal(calls.length, 2)
})

test('origin, host, content type, size, configuration and WAV shape are checked before ASR', async () => {
  const audio = wav()
  for (const headers of [
    { origin: '' }, { origin: 'http://localhost:5178' }, { host: 'outside.invalid' }, { 'sec-fetch-site': 'cross-site' },
  ] as Record<string, string>[]) {
    assert.deepEqual(await post(audio, headers), { status: 403, data: null })
  }
  await expectError(audio, 415, 'format', { 'Content-Type': 'application/json' })
  await expectError(audio, 415, 'format', { 'Content-Encoding': 'gzip' })
  await expectError(wav(16 * 12000 + 1), 413, 'too_long')
  await expectError(wav(16 * 12000 + 1), 413, 'too_long', { 'Transfer-Encoding': 'chunked' })
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const corrupt = Buffer.from(audio)
    corrupt[offset] ^= 128
    await expectError(corrupt, 400, 'invalid_audio')
  }
  await expectError(audio.subarray(0, 40), 400, 'invalid_audio')
  await expectError(audio.subarray(0, -1), 400, 'invalid_audio')
  process.env.DASHSCOPE_API_HOST = 'outside.invalid'
  await expectError(audio, 503, 'config')
  delete process.env.DASHSCOPE_API_HOST
  process.env.DASHSCOPE_ASR_MODEL = 'qwen-plus'
  await expectError(audio, 503, 'config')
  delete process.env.DASHSCOPE_ASR_MODEL
  delete process.env.DASHSCOPE_API_KEY
  await expectError(audio, 503, 'config')
  assert.equal(calls.length, 0)
})

test('reject short clips, silence, DC, faint signals, clicks and high-frequency noise locally', async () => {
  for (const body of [
    wav(2999), wav(6000, () => 0), wav(6000, () => 2400), wav(6000, i => Math.sin(i * 0.1) * 140),
    wav(6000, i => i === 311 ? 30000 : 0), wav(6000, i => i % 2 ? 2500 : -2500),
  ]) await expectError(body, 422, 'no_speech')
  assert.equal(calls.length, 0)
})

test('empty and noise transcripts do not become feedback or trigger a second attempt', async () => {
  const content = ['', '  ', '...', 'NO_SPEECH', '[noise]', '(inaudible)', '[music]', 'Thanks for watching.']
  for (const value of content) {
    handle = req => req.heard(value)
    await expectError(wav(), 422, 'no_speech')
  }
  handle = req => req.reply(200, { choices: [{ message: { content: [{ text: {} }] } }] })
  await expectError(wav(), 422, 'no_speech')
  assert.equal(calls.length, content.length + 1)
})

test('classify provider errors without leaking details or trying enabled alternative models', async () => {
  const failures = [
    [401, 403, 'permission'], [402, 402, 'quota'], [429, 429, 'rate_limit'],
    [504, 504, 'timeout'], [500, 502, 'unavailable'],
  ] as const
  for (const [status, expected, code] of failures) {
    handle = req => req.reply(status, { message: privateValue })
    await expectError(wav(), expected, code)
  }
  handle = req => req.heard(privateValue)
  await expectError(wav(), 502, 'unavailable')
  assert.equal(calls.length, failures.length + 1)
})

test('one in flight, client disconnect aborts ASR, late data cannot release the next request', async () => {
  handle = () => {}
  const controller = new AbortController()
  const firstRequest = once(observed, 'request')
  const aborted = assert.rejects(post(wav(), {}, controller.signal), { name: 'AbortError' })
  const [first] = await firstRequest
  await expectError(wav(), 429, 'busy')
  const closed = new Promise<void>(resolve => first.once('close', resolve))
  controller.abort()
  await Promise.all([aborted, closed])
  assert.equal(first.destroyed, true)
  const secondRequest = once(observed, 'request')
  const result = post(wav())
  const [second] = await secondRequest
  first.heard('Late transcript')
  await expectError(wav(), 429, 'busy')
  second.heard('New transcript')
  assert.deepEqual(await result, { status: 200, data: { text: 'New transcript' } })
  assert.equal(calls.length, 2)
})

test('8-second total deadline aborts stalled recognition and frees the slot', async t => {
  t.mock.method(globalThis, 'setTimeout', (fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
    realTimer(fn, ms === 8000 ? 40 : ms, ...args))
  handle = () => {}
  await expectError(wav(), 504, 'timeout')
  assert.equal(calls[0].destroyed, true)
  handle = req => req.heard('Recovered')
  assert.deepEqual(await post(wav()), { status: 200, data: { text: 'Recovered' } })
  assert.equal(calls.length, 2)
})
