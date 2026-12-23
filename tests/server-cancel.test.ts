// Offline integration tests. Only the network transports are fakes. No microphone,
// real credentials, cloud inference, listening port or live AvatarKit is involved.
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import net from 'node:net'
import { after, mock, test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import dotenv from 'dotenv'
import { WebSocket } from 'ws'
import { encodeWavFromInt16Chunks } from '../src/utils/audioPipeline.js'

// This file runs in its own node --test process. Block real I/O before importing
// the backend, even if someone later removes the test-mode guard by accident.
Object.assign(process.env, {
  SPEAKFLOW_TEST: '1',
  DASHSCOPE_API_HOST: 'dashscope.aliyuncs.com',
  DASHSCOPE_API_KEY: 'test-only',
  DASHSCOPE_LLM_MODEL: 'deepseek-v4.1-flash',
  GEMINI_API_KEY: 'test-only',
  DEEPSEEK_API_KEY: '',
  SPATIUS_API_KEY: '',
  SPATIUS_APP_ID: '',
})
const unexpected: string[] = []
function blocked(name: string): never {
  unexpected.push(name)
  throw new Error('Forbidden in offline test: ' + name)
}
mock.method(dotenv, 'config', () => blocked('dotenv'))
mock.method(net.Server.prototype, 'listen', () => blocked('listen'))
mock.method(net.Socket.prototype, 'connect', () => blocked('connect'))
mock.method(globalThis, 'fetch', () => blocked('fetch / fallback'))
after(() => assert.deepEqual(unexpected, []))

type Message = { role: string; content: string }
// Hold every request open until the test explicitly supplies an ASR response or
// SSE chunk. Intentionally allow late events after destroy() to exercise races.
class Request extends EventEmitter {
  model = ''
  messages: Message[] = []
  destroyed = false
  response = Object.assign(new EventEmitter(), { statusCode: 200 })
  constructor(private accept: (res: EventEmitter) => void) { super() }
  setTimeout() { return this }
  write(body: string) {
    const { model, messages } = JSON.parse(body)
    this.model = model
    this.messages = messages
  }
  end() { this.accept(this.response) }
  destroy(error?: Error) {
    if (this.destroyed) return
    this.destroyed = true
    if (error) queueMicrotask(() => this.emit('error', error))
  }
  heard(content: string) {
    assert.equal(this.model, 'qwen3-asr-flash')
    this.response.emit('data', Buffer.from(JSON.stringify({ choices: [{ message: { content } }] })))
    this.response.emit('end')
  }
  reply(content: string, finish = true) {
    assert.equal(this.model, 'deepseek-v4.1-flash')
    const data = JSON.stringify({ choices: [{ delta: { content } }] })
    this.response.emit('data', Buffer.from('data: ' + data + '\n\n'))
    if (finish) this.response.emit('end')
  }
}

const requests: Request[] = []
mock.method(https, 'request', (options: https.RequestOptions, accept: (res: EventEmitter) => void) => {
  if (options.hostname !== 'dashscope.aliyuncs.com' || options.method !== 'POST') blocked('unexpected HTTPS')
  const req = new Request(accept)
  requests.push(req)
  return req
})
const { handleCoachConnection } = await import('../server/index.js')
const { streamCosyVoice24kDirect } = await import('../server/dashscopeDirect.js')

class CosySocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  cancelled = false
  text = ''
  send(raw: string) {
    const { header, payload } = JSON.parse(raw)
    if (header.action === 'run-task') this.event('task-started')
    if (header.action === 'continue-task') this.text = payload.input.text
    if (payload.input.directive === 'cancel') this.cancelled = true
  }
  event(event: string) {
    this.emit('message', Buffer.from(JSON.stringify({ header: { event } })), false)
  }
  audio(sample = 1) { this.emit('message', Buffer.from([sample, 0]), true) }
  close() {
    this.readyState = WebSocket.CLOSED
    queueMicrotask(() => this.emit('close'))
  }
  terminate() { this.close() }
  assertStopped() {
    assert.equal(this.cancelled, true, 'CosyVoice must receive the cancellation directive')
    assert.equal(this.readyState, WebSocket.CLOSED)
  }
}

// 400 ms of non-silent PCM used only to cross the WAV energy gate.
const wavBase64 = Buffer.from(encodeWavFromInt16Chunks([new Int16Array(4800).fill(1800)])).toString('base64')
type Packet = {
  type: string; sessionId: string; turnId: string; pcmBase64?: string
  role?: string; text?: string; cues?: { end: number; endMs: number }[]
}
class Client extends EventEmitter {
  readyState: number = WebSocket.OPEN
  packets: Packet[] = []
  send(raw: string) { this.packets.push(JSON.parse(raw)) }
  receive(type: string, turnId: string, sessionId = 'a', extra = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ type, turnId, sessionId, ...extra })))
  }
  record(turnId: string, sessionId = 'a') { this.receive('user_audio', turnId, sessionId, { wavBase64 }) }
  close() {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }
  assertNoLatePackets(from: number, turnId: string) {
    const late = this.packets.slice(from).filter(p => p.turnId === turnId && p.type !== 'interrupted')
    assert.deepEqual(late.map(p => p.type), [])
  }
}

function setup(t: TestContext) {
  requests.length = 0
  const client = new Client()
  const sockets: CosySocket[] = []
  handleCoachConnection(client as unknown as WebSocket, {
    streamTts: (text, male, key, signal, onChunk) =>
      streamCosyVoice24kDirect(text, male, key, signal, onChunk, () => {
        const socket = new CosySocket()
        sockets.push(socket)
        return socket as unknown as WebSocket
      }),
  })
  client.receive('configure', '', 'a', { scenarioId: 'interview' })
  t.after(async () => {
    client.close()
    await tick()
    assert.deepEqual(unexpected, [], 'no fallback request, network or dotenv access')
    assert.ok(sockets.every(ws => ws.readyState === WebSocket.CLOSED), 'no leaked synthesis sockets')
    assert.ok(client.packets.every(p => ['ready', 'configured'].includes(p.type) || (p.sessionId && p.turnId)))
    assert.equal(client.packets.some(p => p.type === 'error'), false)
  })
  return { client, sockets }
}

test('an interrupt destroys pending ASR before a transcript exists, without fallback', async t => {
  const { client, sockets } = setup(t)
  client.record('old')
  const pending = requests[0]
  const mark = client.packets.length
  client.receive('interrupt', 'old')
  assert.ok(pending.destroyed)
  pending.heard('A late transcript.')
  await tick()
  client.assertNoLatePackets(mark, 'old')
  assert.equal(requests.length, 1)
  assert.equal(sockets.length, 0)
})

test('interrupt wins even after ASR HTTP end but before its promise continuation', async t => {
  const { client } = setup(t)
  client.record('race')
  requests[0].heard('Discard this transcript.')
  const mark = client.packets.length
  client.receive('interrupt', 'race')
  await tick()
  client.assertNoLatePackets(mark, 'race')
  assert.equal(requests.length, 1)
})

test('a newer recording supersedes ASR and ignores empty, stale and cross-session interrupts', async t => {
  const { client, sockets } = setup(t)
  client.record('first')
  client.record('next')
  assert.ok(requests[0].destroyed)
  client.receive('interrupt', '')
  client.receive('interrupt', 'first')
  client.receive('interrupt', 'next', 'wrong')
  client.record('first')
  client.record('next')
  requests[0].heard('Late.')
  await tick()
  assert.equal(requests[1].destroyed, false)
  requests[1].heard('My new question.')
  await tick()
  assert.deepEqual(requests[2].messages.slice(1), [{ role: 'user', content: 'My new question.' }])
  client.receive('interrupt', 'next')
  assert.ok(requests[2].destroyed)
  requests[2].reply('An old reply must not generate speech.')
  await tick()
  assert.equal(requests.length, 3)
  assert.equal(sockets.length, 0)
})

test('closing the client destroys unconfirmed ASR and ignores late data', async t => {
  const { client } = setup(t)
  client.record('close')
  client.close()
  assert.ok(requests[0].destroyed)
  requests[0].heard('Late after disconnect.')
  await tick()
  assert.equal(requests.length, 1)
})

test('switching session isolates late ASR, audio, history and stale control messages', async t => {
  const { client } = setup(t)
  client.record('past')
  const mark = client.packets.length
  client.receive('configure', '', 'b', { scenarioId: 'daily_talk', resetHistory: true })
  assert.ok(requests[0].destroyed)
  client.record('current', 'b')
  client.receive('configure', '', 'a', { scenarioId: 'interview', resetHistory: true })
  client.record('stale', 'a')
  client.receive('interrupt', 'current', 'a')
  requests[0].heard('From a stale session.')
  requests[1].heard('How was your weekend?')
  await tick()
  assert.equal(requests.length, 3)
  assert.match(requests[2].messages[0].content, /small talk/i)
  assert.deepEqual(requests[2].messages.slice(1), [{ role: 'user', content: 'How was your weekend?' }])
  client.assertNoLatePackets(mark, 'past')
  assert.ok(client.packets.some(p => p.type === 'transcript' && p.turnId === 'current' && p.sessionId === 'b'))
})

test('a text turn from browser dictation can be cancelled before the first model token', async t => {
  const { client, sockets } = setup(t)
  client.receive('user_text', 'dictated', 'a', { text: 'One more thing.' })
  assert.equal(requests.length, 1)
  const mark = client.packets.length
  client.receive('interrupt', 'dictated')
  assert.ok(requests[0].destroyed)
  requests[0].reply('This stale answer should never be played.')
  await tick()
  client.assertNoLatePackets(mark, 'dictated')
  assert.equal(requests.length, 1)
  assert.equal(sockets.length, 0)
})

test('cancelling a greeting closes its socket and discards buffered and late PCM', async t => {
  const { client, sockets } = setup(t)
  client.receive('greet', 'hello')
  sockets[0].audio()
  const mark = client.packets.length
  client.receive('interrupt', 'hello')
  sockets[0].assertStopped()
  sockets[0].audio()
  sockets[0].event('task-finished')
  client.record('new')
  requests[0].heard('Let us start.')
  await tick()
  client.assertNoLatePackets(mark, 'hello')
  assert.deepEqual(requests[1].messages.slice(1), [{ role: 'user', content: 'Let us start.' }])
})

test('interrupt before the first PCM never starts queued synthesis even when late audio arrives', async t => {
  const { client, sockets } = setup(t)
  client.record('early')
  requests[0].heard('Tell me more.')
  await tick()
  requests[1].reply('This is the first sentence. Here is the next sentence. ', false)
  await tick()
  assert.equal(sockets.length, 1)
  client.receive('interrupt', 'early')
  sockets[0].assertStopped()
  const mark = client.packets.length
  sockets[0].audio(1)
  await tick()
  client.assertNoLatePackets(mark, 'early')
  assert.equal(sockets.length, 1)
})

test('interrupt aborts streaming LLM and both TTS jobs, discarding a queued second sentence', async t => {
  const { client, sockets } = setup(t)
  client.record('multi')
  requests[0].heard('Tell me more.')
  await tick()
  const llm = requests[1]
  llm.reply('This is the first sentence. Here is the next sentence. ', false)
  await tick()
  assert.equal(sockets.length, 1)
  sockets[0].audio(1)
  await tick()
  assert.equal(sockets.length, 2)
  sockets[1].audio(2)
  await tick()
  const mark = client.packets.length
  assert.deepEqual(client.packets.filter(p => p.type === 'audio').map(p => p.pcmBase64), ['AQA='])
  client.receive('interrupt', 'multi')
  assert.ok(llm.destroyed)
  for (const socket of sockets) {
    socket.assertStopped()
    socket.audio(3)
    socket.event('task-failed')
  }
  llm.reply('Another late sentence.')
  await tick()
  client.assertNoLatePackets(mark, 'multi')
  assert.equal(requests.length, 2)
  assert.equal(sockets.length, 2)
  client.record('correction')
  requests[2].heard('I meant the second example.')
  await tick()
  assert.deepEqual(requests[3].messages.slice(1), [
    { role: 'user', content: 'Tell me more.' },
    { role: 'user', content: 'I meant the second example.' },
  ])
})

test('turn_end cues follow UTF-16 sentence offsets and cumulative PCM duration in playback order', async t => {
  const { client, sockets } = setup(t)
  const first = 'The project was called Sky 🚀.'
  const second = 'What did you change?'
  const reply = [first, second, first].join(' ')
  client.receive('user_text', 'story', 'a', { text: 'Repeat the name for me.' })
  requests[0].reply(reply)
  await tick()
  sockets[0].audio(1)
  await tick()
  assert.deepEqual(sockets.map(s => s.text), [first, second, first])
  // Finish the last synthesis first. Its PCM must stay behind both prior sentences.
  sockets[2].audio(4)
  sockets[2].event('task-finished')
  sockets[1].emit('message', Buffer.alloc(96, 3), true)
  sockets[1].event('task-finished')
  await tick()
  assert.ok(!client.packets.some(p => p.type === 'turn_end'))
  sockets[0].emit('message', Buffer.alloc(48, 2), true)
  sockets[0].event('task-finished')
  await tick()

  const packets = client.packets.filter(p => p.turnId === 'story')
  assert.equal(packets.find(p => p.type === 'transcript' && p.role === 'assistant')?.text, reply)
  const pcm = packets.filter(p => p.type === 'audio').map(p => Buffer.from(p.pcmBase64!, 'base64'))
  assert.deepEqual(pcm.map(b => b[0]), [1, 2, 3, 4])
  const elapsed = (n: number) => pcm.slice(0, n).reduce((bytes, b) => bytes + b.length, 0) / 48
  const ends = packets.filter(p => p.type === 'turn_end')
  assert.equal(ends.length, 1)
  assert.deepEqual(ends[0].cues, [
    { end: first.length, endMs: elapsed(2) },
    { end: first.length + 1 + second.length, endMs: elapsed(3) },
    { end: reply.length, endMs: elapsed(pcm.length) },
  ])
})

test('interrupt drops accumulated cues and late PCM without shifting the next turn', async t => {
  const { client, sockets } = setup(t)
  client.receive('user_text', 'old', 'a', { text: 'Tell me more.' })
  requests[0].reply('This first sentence is complete. This one is still streaming.')
  await tick()
  sockets[0].audio(1)
  await tick()
  sockets[0].event('task-finished')
  await tick()
  sockets[1].audio(2)
  client.receive('interrupt', 'old')
  sockets[1].assertStopped()
  const mark = client.packets.length
  const reply = 'Please go ahead.'
  client.receive('user_text', 'new', 'a', { text: 'Let me clarify.' })
  requests[1].reply(reply)
  await tick()
  sockets[1].audio(3)
  sockets[1].event('task-finished')
  sockets[2].audio(4)
  sockets[2].event('task-finished')
  await tick()
  client.assertNoLatePackets(mark, 'old')
  const ends = client.packets.filter(p => p.type === 'turn_end')
  assert.deepEqual(ends.map(p => p.turnId), ['new'])
  assert.deepEqual(ends[0].cues, [{ end: reply.length, endMs: 2 / 48 }])
})

test('server turn_end alone cannot commit unheard replies. Only matching playback_end commits once', async t => {
  const { client, sockets } = setup(t)
  const fern = 'I worked on a project called Fern.'
  const flow = 'Actually, the project was called Flow, not Fern.'
  const followUp = 'What was the name of my project?'
  const played = 'What did you do on that project?'
  async function finishTurn(id: string, input: string, response: string) {
    const index = requests.length
    client.record(id)
    requests[index].heard(input)
    await tick()
    requests[index + 1].reply(response)
    await tick()
    const tts = sockets.at(-1)!
    assert.equal(tts.text, response)
    tts.audio()
    tts.event('task-finished')
    await tick()
    assert.ok(client.packets.some(p => p.type === 'turn_end' && p.turnId === id))
  }
  await finishTurn('one', fern, 'This reply was interrupted.')
  client.receive('playback_end', 'one', 'wrong')
  client.receive('interrupt', 'one')
  client.receive('playback_end', 'one')
  await finishTurn('two', flow, played)
  assert.deepEqual(requests[3].messages.slice(1), [
    { role: 'user', content: fern },
    { role: 'user', content: flow },
  ])
  client.receive('playback_end', 'two')
  client.receive('playback_end', 'two')
  client.record('three')
  requests[4].heard(followUp)
  await tick()
  assert.deepEqual(requests[5].messages.slice(1), [
    { role: 'user', content: fern },
    { role: 'user', content: flow },
    { role: 'assistant', content: played },
    { role: 'user', content: followUp },
  ])
})
