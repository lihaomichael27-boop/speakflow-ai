// In-memory WebSocket, stub providers and fixture PCM only. Tests the real turn
// handler and what enters a model request. No claim about a model's answers.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { after, mock, test, type TestContext } from 'node:test'
import net from 'node:net'
import https from 'node:https'
import dotenv from 'dotenv'
import { WebSocket } from 'ws'
import type { ChatHistoryItem } from '../server/dashscopeDirect.js'
import { encodeWavFromInt16Chunks } from '../src/utils/audioPipeline.js'

Object.assign(process.env, {
  SPEAKFLOW_TEST: '1',
  SPEAKFLOW_PRIMARY_ONLY: '0', DASHSCOPE_API_KEY: 'offline',
  DASHSCOPE_ASR_MODEL: 'qwen3-asr-flash', DASHSCOPE_TTS_MODEL: 'cosyvoice-v3-flash',
  DASHSCOPE_LLM_MODEL: 'deepseek-v4.1-flash', GEMINI_API_KEY: '', DEEPSEEK_API_KEY: '',
})
const prohibited: string[] = []
function deny(name: string): never {
  prohibited.push(name)
  throw new Error(name)
}
mock.method(dotenv, 'config', () => deny('dotenv'))
mock.method(https, 'request', () => deny('https'))
mock.method(net.Server.prototype, 'listen', () => deny('listen'))
mock.method(net.Socket.prototype, 'connect', () => deny('connect'))
mock.method(globalThis, 'fetch', () => deny('fetch'))
after(() => assert.deepEqual(prohibited, []))

const { handleCoachConnection } = await import('../server/index.js')
type Services = NonNullable<Parameters<typeof handleCoachConnection>[1]>
type Packet = {
  type: string; turnId: string; sessionId: string; reason?: string; role?: string; text?: string
  partial?: boolean; caption?: string; completeCaption?: boolean; sentSentences?: number
  canReplay?: boolean; pcmBase64?: string; attempts?: { model: string; status: string }[]
  asrModel?: string; llmModel?: string; ttsModel?: string; ttsEngine?: string
  preferredModels?: Record<string, string>; attemptedModels?: Record<string, string[]>
  succeededModels?: Record<string, string>
}
class Wire extends EventEmitter {
  readyState: number = WebSocket.OPEN
  sessionId = 'one'
  packets: Packet[] = []
  send(raw: string) {
    const packet: Packet = JSON.parse(raw)
    this.packets.push(packet)
    this.emit('packet', packet)
  }
  receive(type: string, turnId: string, extra: Record<string, unknown> = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ type, sessionId: this.sessionId, turnId, ...extra })))
  }
  configure(sessionId: string, scenarioId: string) {
    this.sessionId = sessionId
    this.receive('configure', '', { scenarioId })
  }
  of(turnId: string, type: string) {
    return this.packets.filter(p => p.turnId === turnId && p.type === type)
  }
}

const wavBase64 = Buffer.from(encodeWavFromInt16Chunks([new Int16Array(4800).fill(1700)])).toString('base64')
const placeholder = (index: number) => 'Fixture ' + index + '.'
function open(t: TestContext, overrides: Services = {}) {
  const wire = new Wire()
  const prompts: { prompt: string; history: ChatHistoryItem[]; text: string }[] = []
  const synthesized: string[] = []
  handleCoachConnection(wire as unknown as WebSocket, {
    transcribe: async () => 'Fixture input.',
    streamLLM: async (prompt, history, text, _key, model, _signal, firstToken, sentence) => {
      prompts.push({ prompt, history: structuredClone(history), text })
      const fullText = placeholder(prompts.length)
      firstToken(model)
      sentence(fullText, 0)
      return { fullText, modelUsed: model }
    },
    streamTts: async (text, _male, _key, _signal, emit) => {
      synthesized.push(text)
      emit(Buffer.from([1, 0]), 'fixture')
      return { totalBytes: 2, engineLabel: 'fixture' }
    },
    ...overrides,
  })
  wire.configure('one', 'interview')
  t.after(async () => {
    wire.readyState = WebSocket.CLOSED
    wire.emit('close')
    await tick()
    assert.deepEqual(prohibited, [])
  })
  return { wire, prompts, synthesized }
}

test('a standalone pause after an interrupt neither starts a reply nor adds a practice turn', async t => {
  const words = ['My first answer.', '嗯。', '嗯，let me explain.']
  const { wire, prompts, synthesized } = open(t, { transcribe: async () => words.shift()! })
  wire.receive('user_audio', 'first', { wavBase64 })
  await tick()
  wire.receive('interrupt', 'first')
  assert.equal(wire.of('first', 'interrupted').length, 1)
  wire.receive('user_audio', 'pause', { wavBase64 })
  await tick()
  assert.equal(wire.of('pause', 'noise_ignored').length, 1)
  assert.equal(wire.of('pause', 'transcript').length, 0)
  assert.equal(wire.of('pause', 'audio').length, 0)
  assert.equal(wire.of('pause', 'turn_end').length, 0)
  assert.equal(prompts.length, 1)
  assert.equal(synthesized.length, 1)
  wire.receive('user_audio', 'resume', { wavBase64 })
  await tick()
  assert.equal(prompts[1].text, '嗯，let me explain.')
  assert.deepEqual(prompts[1].history, [{ role: 'user', text: 'My first answer.' }])
  assert.equal(wire.of('resume', 'turn_end').length, 1)
})

test('standalone Mandarin pauses tolerate punctuation without swallowing real short answers', async () => {
  const { isValidHeardSpeech } = await import('../server/speech.js')
  for (const filler of ['嗯', '嗯。', 'HEARD: 嗯，嗯…', ' “嗯” ', '嗯嗯！']) {
    assert.equal(isValidHeardSpeech(filler, 0.4), '', filler)
  }
  for (const reply of ['Yes.', 'No.', 'Thank you.', '嗯，I agree.', 'Actually, let me clarify.', '嗯，我来解释。']) {
    assert.equal(isValidHeardSpeech(reply, 0.4), reply)
  }
})

test('turn deadline aborts an unresolved ASR and later results cannot take over the next turn', async t => {
  let release!: (text: string) => void
  let asrSignal!: AbortSignal
  const { wire, prompts } = open(t, {
    turnBudgetMs: 20,
    transcribe: async (_wav, _key, signal) => {
      asrSignal = signal
      return new Promise(resolve => { release = resolve })
    },
  })
  const failed = new Promise<Packet>((resolve, reject) => {
    const guard = setTimeout(() => reject(new Error('no turn deadline')), 1500)
    wire.on('packet', (p: Packet) => {
      if (p.type === 'error') { clearTimeout(guard); resolve(p) }
    })
  })
  wire.receive('user_audio', 'stuck', { wavBase64 })
  const error = await failed
  assert.equal(error.reason, 'timeout')
  assert.equal(error.partial, false)
  assert.equal(asrSignal.aborted, true)
  const mark = wire.packets.length
  wire.receive('user_text', 'fresh', { text: 'Continue.' })
  release('Old transcript.')
  await tick()
  assert.ok(wire.packets.slice(mark).every(p => p.turnId === 'fresh'))
  assert.equal(wire.of('fresh', 'turn_end').length, 1)
  assert.deepEqual(prompts.map(p => p.history), [[]])
})

for (const failAt of [0, 1]) {
  test('partial PCM in sentence ' + (failAt + 1) + ' is never retried or committed until manual replay', async t => {
    const lines = [placeholder(1), placeholder(2)]
    let calls = 0
    const tts: string[] = []
    let rejectJob!: (err: Error) => void
    let late!: () => void
    const { wire } = open(t, {
      streamLLM: async (_system, _history, _text, _key, model, _signal, first, sentence) => {
        calls++
        first(model)
        for (const [index, line] of lines.entries()) sentence(line, index)
        return { fullText: lines.join(' '), modelUsed: model }
      },
      streamTts: async (text, _male, _key, _signal, emit) => {
        const n = tts.length
        tts.push(text)
        emit(Buffer.from([n + 1, 0]), 'fixture')
        if (n === failAt) {
          late = () => emit(Buffer.from([99, 0]), 'fixture')
          return new Promise((_resolve, reject) => { rejectJob = reject })
        }
        return { totalBytes: 2, engineLabel: 'fixture' }
      },
    })
    wire.receive('user_text', 'original', { text: 'Start.' })
    await tick()
    rejectJob(new Error('socket closed after audio'))
    await tick()
    const [error] = wire.of('original', 'error')
    assert.equal(error.partial, true)
    assert.equal(error.sentSentences, failAt)
    assert.equal(error.completeCaption, true)
    assert.equal(error.caption, lines.join(' '))
    assert.equal(error.canReplay, true)
    const partial = wire.of('original', 'metrics').at(-1)!
    assert.equal(partial.ttsModel, undefined)
    assert.equal(partial.ttsEngine, 'cosyvoice-v3-flash:loongava_v3')
    assert.equal(partial.llmModel, 'deepseek-v4.1-flash')
    assert.equal(partial.asrModel, undefined)
    assert.equal(wire.of('original', 'turn_end').length, 0)
    assert.deepEqual(wire.of('original', 'audio').map(p => p.pcmBase64), ['AQA=', 'AgA='].slice(0, failAt + 1))
    const mark = wire.packets.length
    late()
    wire.receive('playback_end', 'original')
    await tick()
    assert.equal(wire.packets.length, mark)
    assert.deepEqual(tts, lines)
    wire.receive('replay', 'manual', { sourceTurnId: 'original' })
    await tick()
    assert.equal(calls, 1)
    assert.deepEqual(tts, [...lines, lines.join(' ')])
    assert.equal(wire.of('manual', 'audio').length, 1)
    assert.equal(wire.of('manual', 'turn_end').length, 1)
    const manual = wire.of('manual', 'metrics').at(-1)!
    assert.deepEqual(manual.succeededModels, { tts: 'cosyvoice-v3-flash' })
    wire.receive('playback_end', 'manual')
    wire.receive('replay', 'stale', { sourceTurnId: 'original' })
    await tick()
    assert.equal(wire.of('stale', 'error').length, 1)
    assert.equal(tts.length, 3)
  })
}

test('LLM stream break keeps incomplete subtitles distinct and disables replay of an unfinished reply', async t => {
  let stop!: (e: Error) => void
  let attemptCount = 0
  const { wire, synthesized } = open(t, {
    streamLLM: async (_system, _history, _text, _key, model, _signal, first, sentence) => {
      attemptCount++
      first(model)
      sentence(placeholder(1), 0)
      return new Promise((_resolve, reject) => { stop = reject })
    },
  })
  wire.receive('user_text', 'broken', { text: 'Start.' })
  await tick()
  stop(new Error('HTTP 503'))
  await tick()
  assert.equal(attemptCount, 1)
  assert.equal(wire.of('broken', 'turn_end').length, 0)
  assert.equal(wire.of('broken', 'metrics').at(-1)?.llmModel, undefined)
  assert.deepEqual(synthesized, [placeholder(1)])
  const [error] = wire.of('broken', 'error')
  assert.equal(error.caption, placeholder(1))
  assert.equal(error.completeCaption, false)
  assert.equal(error.canReplay, false)
  assert.equal(error.partial, true)
})

test('session change fences out late model tokens, speech, transcripts and the previous prompt', async t => {
  let release!: () => void
  const prompts: string[] = []
  const { wire, synthesized } = open(t, {
    streamLLM: async (prompt, _history, text, _key, model, _signal, first, sentence) => {
      prompts.push(prompt)
      if (prompts.length === 1) await new Promise<void>(resolve => { release = resolve })
      first(model)
      sentence(text, 0)
      return { fullText: text, modelUsed: model }
    },
  })
  wire.receive('user_text', 'old', { text: 'Interview.' })
  wire.configure('two', 'daily_talk')
  const mark = wire.packets.length
  wire.receive('user_text', 'new', { text: 'Daily.' })
  release()
  await tick()
  assert.deepEqual(synthesized, ['Daily.'])
  assert.match(prompts[1], /small talk/i)
  assert.ok(wire.packets.slice(mark).every(p => p.sessionId === 'two' && p.turnId === 'new'))
})

const conversations = [
  [
    'I was responsible of onboarding for a notes app called Fern.',
    'We simplified the signup process from five steps to three.',
    'The completion rate increased from forty percent to fifty percent.',
    'What was the name of my app, and by how many percentage points did completion improve?',
    'Sorry, I meant forty-eight percent, not fifty. What was the increase?',
  ],
  [
    'I was responsible of activation for a design app called Willow.',
    'We changed the workflow from eight steps to four.',
    'The activation rate increased from twenty-one percent to thirty percent.',
    'Which app did I mention and by how many percentage points did activation improve?',
    'Sorry, I meant thirty-three percent, not thirty. What was the increase?',
  ],
]
for (const [index, turns] of conversations.entries()) {
  test('five turns preserve original user facts, corrections and prompt boundaries, corpus ' + (index + 1), async t => {
    let pos = 0
    const { wire, prompts } = open(t, { transcribe: async () => turns[pos++] })
    const previous: ChatHistoryItem[] = []
    for (const [i, text] of turns.entries()) {
      const id = 'voice-' + i
      wire.receive('user_audio', id, { wavBase64 })
      await tick()
      assert.equal(wire.of(id, 'turn_end').length, 1)
      const sent = prompts[i]
      assert.equal(sent.text, text)
      assert.deepEqual(sent.history, previous)
      assert.match(sent.prompt, /project names, metric names/i)
      assert.match(sent.prompt, /latest explicit correction/i)
      assert.match(sent.prompt, /percentage points/i)
      assert.match(sent.prompt, /34 words/)
      assert.match(sent.prompt, /Stop after the second sentence/)
      assert.doesNotMatch(sent.prompt, /HEARD:|REPLY:|Fern|Willow/)
      wire.receive('playback_end', id)
      previous.push({ role: 'user', text }, { role: 'model', text: placeholder(i + 1) })
    }
    assert.equal(pos, 5)
    assert.equal(wire.packets.filter(p => p.type === 'error').length, 0)
  })
}

test('per-turn model reporting distinguishes configured, attempted and successful providers', async t => {
  const { wire } = open(t, {
    streamLLM: async (_system, _history, _text, _key, model, _signal, first, sentence) => {
      if (model === 'deepseek-v4.1-flash') throw new Error('HTTP 503')
      const text = placeholder(1)
      first(model)
      sentence(text, 0)
      return { fullText: text, modelUsed: model }
    },
  })
  wire.receive('user_audio', 'voice', { wavBase64 })
  await tick()
  const reports = wire.of('voice', 'metrics')
  const first = reports[0]
  const final = reports.at(-1)!
  assert.equal(first.preferredModels?.llm, 'deepseek-v4.1-flash')
  assert.deepEqual(first.succeededModels, {})
  assert.deepEqual(final.attemptedModels?.llm, ['deepseek-v4.1-flash', 'qwen-plus'])
  assert.equal(final.llmModel, 'qwen-plus')
  assert.deepEqual(final.succeededModels, {
    asr: 'qwen3-asr-flash', llm: 'qwen-plus', tts: 'cosyvoice-v3-flash',
  })
  assert.equal(wire.of('voice', 'turn_end').length, 1)
})
