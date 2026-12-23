// Offline checks of what each provider would receive. No synthesized transcript
// here is evidence of recognition accuracy or a model adopting the requested tone.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { after, beforeEach, mock, test, type TestContext } from 'node:test'
import https from 'node:https'
import net from 'node:net'
import dotenv from 'dotenv'
import { WebSocket } from 'ws'
import { characters } from '../server/coaches.js'
import { encodeWavFromInt16Chunks } from '../src/utils/audioPipeline.js'

Object.assign(process.env, {
  SPEAKFLOW_TEST: '1', SPEAKFLOW_PRIMARY_ONLY: '0',
  DASHSCOPE_API_KEY: 'fixture', DASHSCOPE_LLM_MODEL: 'deepseek-v4.1-flash',
  DASHSCOPE_TTS_MODEL: 'cosyvoice-v3-flash', DASHSCOPE_ASR_MODEL: 'qwen3-asr-flash',
  GEMINI_LLM_MODEL: 'gemini-3.1-flash-lite', GEMINI_API_KEY: 'fixture',
  DEEPSEEK_MODEL: 'deepseek-chat', DEEPSEEK_API_KEY: '',
  SPATIUS_API_KEY: '', SPATIUS_AVATAR_ID: '', SPATIUS_APP_ID: '',
})
const violations: string[] = []
function deny(action: string): never {
  violations.push(action)
  throw new Error('Unexpected ' + action)
}
mock.method(dotenv, 'config', () => deny('dotenv'))
mock.method(https, 'request', () => deny('HTTPS'))
mock.method(net.Server.prototype, 'listen', () => deny('server'))
mock.method(net.Socket.prototype, 'connect', () => deny('network'))

// Only explicit fixtures are returned. An unexpected provider attempt fails the test.
const sent: { prompt: string; audio: boolean }[] = []
let fixture: 'deepseek' | 'gemini' | undefined
mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
  const body = JSON.parse(String(request.body))
  if (fixture === 'deepseek' && url.includes('api.deepseek.com')) {
    sent.push({ prompt: body.messages[0].content, audio: false })
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Fixture.' } }] }))
  }
  if (fixture === 'gemini' && url.includes('generativelanguage.googleapis.com')) {
    const audio = !!body.contents.at(-1).parts[0].inlineData
    sent.push({ prompt: body.systemInstruction.parts[0].text, audio })
    const fragments = audio ? ['HEA', 'RD: Thank you!\nRE', 'PLY: Fixture.'] : ['Fixture.']
    return new Response(fragments.map(text =>
      'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
    ).join('\n\n'))
  }
  return deny('fetch')
})
beforeEach(() => { fixture = undefined; sent.length = 0; process.env.DEEPSEEK_API_KEY = '' })
after(() => assert.deepEqual(violations, []))

const { handleCoachConnection } = await import('../server/index.js')
type Services = NonNullable<Parameters<typeof handleCoachConnection>[1]>
type Packet = { type: string; role?: string; text?: string; turnId?: string }
const [clara, halima, kian, julian] = characters

// A synthetic tone for the WAV duration and volume gates, not a speech sample.
function tone(ms = 360, gain = 1800) {
  const pcm = Int16Array.from({ length: ms * 12 }, (_, i) => gain * Math.sin(2 * Math.PI * 220 * i / 12000))
  return Buffer.from(encodeWavFromInt16Chunks([pcm])).toString('base64')
}

function client(t: TestContext, overrides: Services = {}) {
  const packets: Packet[] = []
  const prompts: string[] = []
  const speech: { text: string; male: boolean }[] = []
  const ws = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(raw: string) { packets.push(JSON.parse(raw)) },
  })
  handleCoachConnection(ws as unknown as WebSocket, {
    transcribe: async () => 'Thank you!',
    streamLLM: async (prompt, _history, _text, _key, model, _signal, first, sentence) => {
      prompts.push(prompt)
      first(model)
      sentence('Fixture.', 0)
      return { fullText: 'Fixture.', modelUsed: model }
    },
    streamTts: async (text, male, _key, _signal, emit) => {
      speech.push({ text, male })
      emit(Buffer.from([1, 0]), 'fixture')
      return { totalBytes: 2, engineLabel: 'fixture' }
    },
    ...overrides,
  })
  let session = 0
  const send = (type: string, fields: Record<string, unknown>) =>
    ws.emit('message', Buffer.from(JSON.stringify({ type, sessionId: String(session), ...fields })))
  function select(scenarioId: string, teacherId: string) {
    session++
    send('configure', { scenarioId, teacherId, systemPrompt: 'untrusted', teacherName: 'untrusted' })
  }
  t.after(() => {
    ws.emit('close')
    assert.deepEqual(packets.filter(p => p.type === 'error'), [])
  })
  return { select, send, packets, prompts, speech }
}

test('each avatar ID serves the verified SDK frame for its coach', () => {
  const frames = new Map([
    ['Clara', '3bc5bcc57fc3905cc4b1324e2e7636a5ace45eeab890946bc319d84dd62f4638'],
    ['Halima', 'ed5f7f1b612511be76b6c89cfdbc7d06ddd30dded22571bbedef37baea534b22'],
    ['Kian', 'b7975f844be35dd25ca0195263373a118844ca41d32301d8976abb8a7caed2ac'],
    ['Julian', '765d87c1b8d61d2b125fd25c9acff9cdee420a75c70b68a53df34a713d6a08d1'],
  ])
  assert.equal(characters.length, frames.size)
  for (const { id, name } of characters) {
    const frame = readFileSync(new URL(`../public/coaches/${id}.png`, import.meta.url))
    assert.equal(createHash('sha256').update(frame).digest('hex'), frames.get(name), name)
  }
})

test('public coach metadata contains a short style and excludes model instructions', () => {
  assert.deepEqual(characters.map(c => c.name), ['Clara', 'Halima', 'Kian', 'Julian'])
  for (const teacher of characters) {
    assert.ok(teacher.style.length && teacher.style.length <= 25)
    assert.deepEqual(Object.keys(teacher).sort(), ['gender', 'id', 'name', 'role', 'style'])
  }
})

for (const [scene, goal, detail] of [
  ['interview', /interview coach/i, /personal contribution, decision criteria/i],
  ['daily_talk', /everyday small talk/i, /curiosity about one specific detail/i],
  ['biz_pitch', /overseas business buyer/i, /evidence supports a product claim/i],
] as const) {
  test('all four coach styles preserve the selected goal in ' + scene, async t => {
    const c = client(t)
    const styles = [/warm and patient/i, /relaxed, everyday English/i, /precise, analytical/i, /pragmatic and concise/i]
    for (const [i, teacher] of characters.entries()) {
      c.select(scene, teacher.id)
      c.send('user_text', { turnId: 'new', text: 'Good morning.', teacherId: teacher.id, style: 'untrusted' })
      await tick()
      const prompt = c.prompts[i]
      assert.match(prompt, goal)
      assert.match(prompt, /scenario and its goal take priority/i)
      assert.match(prompt, new RegExp(teacher.name))
      assert.match(prompt, styles[i])
      assert.doesNotMatch(prompt, /untrusted|HEARD:|REPLY:/)
      assert.equal(c.speech[i].male, teacher.gender === 'male')
      c.send('playback_end', { turnId: 'new' })
    }
    assert.match(c.prompts[2], detail)
    if (scene !== 'interview') assert.doesNotMatch(c.prompts.join(' '), /sample answer|multi-part question/i)
    if (scene === 'daily_talk') assert.doesNotMatch(c.prompts.join(' '), /pricing|delivery|metric names|decision criteria/)
    if (scene === 'biz_pitch') assert.match(c.prompts[3], /pricing, delivery or partnership terms/)
    assert.equal(new Set(c.prompts).size, 4)
  })
}

test('interview recall keeps candidate evidence distinct from a coach suggestion in the primary model request', async t => {
  const action = 'We moved inspections from the warehouse to the factory.'
  const question = 'What changed and how much money did it save?'
  const suggestion = 'Did that save money?'
  const clips = [action, question]
  const requests: { prompt: string; history: { role: string; text: string }[]; text: string; model: string }[] = []
  const c = client(t, {
    transcribe: async () => clips.shift()!,
    streamLLM: async (prompt, history, text, _key, model, _signal, first, sentence) => {
      requests.push({ prompt, history: structuredClone(history), text, model })
      first(model)
      sentence(suggestion, 0)
      return { fullText: suggestion, modelUsed: model }
    },
  })
  c.select('interview', halima.id)
  for (const turnId of ['action', 'recall']) {
    c.send('user_audio', { turnId, wavBase64: tone() })
    await tick()
    c.send('playback_end', { turnId })
  }
  assert.equal(requests.length, 2)
  const recall = requests[1]
  assert.equal(recall.model, 'deepseek-v4.1-flash')
  assert.deepEqual(recall.history, [{ role: 'user', text: action }, { role: 'model', text: suggestion }])
  assert.equal(recall.text, question)
  assert.equal(recall.prompt, requests[0].prompt)
  assert.doesNotMatch(recall.prompt, /warehouse|factory|money/)
  assert.match(recall.prompt, /earlier examples are not evidence/i)
  assert.match(recall.prompt, /outcome is unknown, omit it from the example/i)
  assert.match(recall.prompt, /answer every known part before flagging missing information/i)
  assert.match(recall.prompt, /specific action and the original and revised details/i)
})

test('a short thanks reaches the coach but silence, very weak clips and noise markers do not', async t => {
  const results = ['Thank you!', '[NO_SPEECH]', 'Hmm.', 'Thanks for watching.']
  let transcribed = 0
  const c = client(t, { transcribe: async () => results[transcribed++] })
  c.select('daily_talk', halima.id)
  for (const [index, wavBase64] of [tone(200), tone(360, 0), tone(360, 60), tone(), tone(), tone(), tone()].entries()) {
    c.send('user_audio', { turnId: String(index), wavBase64 })
    await tick()
    if (index === 3) c.send('playback_end', { turnId: String(index) })
  }
  assert.equal(transcribed, 4)
  assert.equal(c.packets.filter(p => p.type === 'noise_ignored').length, 6)
  assert.deepEqual(c.packets.filter(p => p.role === 'user').map(p => p.text), ['Thank you!'])
  assert.equal(c.prompts.length, 1)
  assert.match(c.prompts[0], /brief acknowledgment, thanks or farewell/)
  assert.match(c.prompts[0], /Halima/)
  assert.equal(c.speech.length, 1)
})

for (const route of ['deepseek', 'gemini-text', 'gemini-audio'] as const) {
  test(route + ' preserves teacher style and confines HEARD/REPLY to multimodal input', async t => {
    fixture = route === 'deepseek' ? 'deepseek' : 'gemini'
    if (route === 'deepseek') process.env.DEEPSEEK_API_KEY = 'fixture'
    const audio = route === 'gemini-audio'
    const teacher = route === 'deepseek' ? kian : audio ? clara : julian
    const tried: string[] = []
    const c = client(t, {
      transcribe: async () => {
        if (audio) throw new Error('HTTP 503')
        return 'Thank you!'
      },
      streamLLM: async prompt => { tried.push(prompt); throw new Error('HTTP 503') },
    })
    c.select('interview', teacher.id)
    c.send('user_audio', { turnId: 'test', wavBase64: tone() })
    await tick()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].audio, audio)
    assert.match(sent[0].prompt, new RegExp(teacher.name))
    assert.match(sent[0].prompt, /project names, metric names/)
    if (audio) {
      assert.equal(tried.length, 0)
      assert.match(sent[0].prompt, /warm and patient/)
      assert.match(sent[0].prompt, /HEARD:[\s\S]*REPLY:/)
    } else {
      assert.equal(tried.length, 3)
      assert.ok(tried.every(prompt => prompt === sent[0].prompt))
      assert.doesNotMatch(sent[0].prompt, /HEARD:|REPLY:/)
    }
    assert.deepEqual(c.packets.filter(p => p.role === 'user').map(p => p.text), ['Thank you!'])
    assert.deepEqual(c.speech, [{ text: 'Fixture.', male: teacher.gender === 'male' }])
  })
}
