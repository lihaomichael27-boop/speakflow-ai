import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PlaybackTurn } from '../src/utils/playbackTurn.js'

type Key = { sessionId: string; turnId: string }

// In-memory transport + AvatarKit controller. These are synthetic callbacks,
// including reentrant callbacks inside send/interrupt, not browser playback.
class Playback {
  turn = new PlaybackTurn()
  frames: [number, boolean][] = []
  completed: string[] = []
  sdkId: string | null = 'sdk-1'
  onSend?: (end: boolean) => void

  begin(): Key {
    return { sessionId: this.turn.sessionId, turnId: this.turn.begin() }
  }
  send(buffer: ArrayBuffer, end = false) {
    this.frames.push([buffer.byteLength, end])
    this.onSend?.(end)
    return this.sdkId
  }
  audio({ sessionId, turnId }: Key, bytes = 4) {
    return this.turn.accepts(sessionId, turnId) && this.turn.append(this, new ArrayBuffer(bytes))
  }
  end({ sessionId, turnId }: Key) {
    if (!this.turn.accepts(sessionId, turnId)) return
    const id = this.turn.end(this)
    if (id) this.completed.push(id)
  }
  observe(state: 'playing' | 'idle' | 'paused') {
    const id = this.turn.observe(state)
    if (id) this.completed.push(id)
  }
  interrupt() {
    const id = this.turn.cancel()
    this.observe('idle') // AvatarKit can call back before interrupt() returns.
    return id
  }
}

test('session and turn guards precede all PCM and end-frame processing', () => {
  const p = new Playback()
  assert.equal(p.turn.append(p, new ArrayBuffer(2)), false)
  assert.equal(p.turn.end(p), undefined)
  const key = p.begin()
  assert.throws(() => p.begin())
  assert.equal(p.turn.id, key.turnId)
  assert.equal(p.turn.accepts(key.sessionId, key.turnId), true)
  for (const wrong of [{ ...key, turnId: '' }, { ...key, turnId: 'old' }, { ...key, sessionId: 'old' }]) {
    assert.equal(p.audio(wrong), false)
    p.end(wrong)
  }
  assert.deepEqual(p.frames, [])
  assert.equal(p.turn.hasAudio, false)
})

test('no empty streams or misaligned PCM, one empty terminal frame only after valid audio', () => {
  const p = new Playback()
  const key = p.begin()
  for (const size of [0, 1, 3]) assert.equal(p.audio(key, size), false)
  assert.throws(() => p.end(key))
  assert.deepEqual(p.frames, [])
  assert.equal(p.turn.hasAudio, false)
  assert.equal(p.turn.isClosed, false)
  assert.equal(p.audio(key, 2), true)
  assert.equal(p.audio(key, 5), false)
  assert.equal(p.audio(key, 8), true)
  p.end(key)
  p.end(key)
  assert.equal(p.audio(key), false)
  assert.deepEqual(p.frames, [[2, false], [8, false], [0, true]])
})

test('turn_end before SDK playback stays interruptible and waits for playing then idle', () => {
  const p = new Playback()
  const key = p.begin()
  p.audio(key)
  p.end(key)
  assert.equal(p.turn.isClosed, true)
  assert.equal(p.turn.hasAudio, true)
  assert.throws(() => p.begin())
  for (const state of ['idle', 'paused', 'playing', 'paused', 'playing'] as const) p.observe(state)
  assert.deepEqual(p.completed, [])
  p.observe('idle')
  p.observe('idle')
  p.end(key)
  assert.deepEqual(p.completed, [key.turnId])
  assert.equal(p.turn.id, null)
  assert.equal(p.turn.hasAudio, false)
  assert.equal(p.turn.cancel(), null)
})

test('playing and idle before turn_end wait for the matching terminal frame', () => {
  const p = new Playback()
  const key = p.begin()
  p.audio(key)
  p.observe('playing')
  p.observe('idle')
  p.end({ ...key, turnId: 'other' })
  assert.equal(p.turn.id, key.turnId)
  assert.deepEqual(p.completed, [])
  p.end(key)
  p.end(key)
  assert.deepEqual(p.completed, [key.turnId])
  assert.deepEqual(p.frames, [[4, false], [0, true]])
})

test('additional PCM after a sentence gap requires a fresh playback cycle', () => {
  const p = new Playback()
  const key = p.begin()
  p.audio(key)
  p.observe('playing')
  p.observe('idle')
  p.audio(key)
  p.end(key)
  p.observe('idle')
  assert.deepEqual(p.completed, [])
  p.observe('playing')
  p.observe('idle')
  assert.deepEqual(p.completed, [key.turnId])
})

test('a stale playing callback before the first PCM cannot complete a new turn', () => {
  const p = new Playback()
  const key = p.begin()
  p.observe('playing')
  p.audio(key)
  p.end(key)
  p.observe('idle')
  assert.deepEqual(p.completed, [])
  p.observe('playing')
  p.observe('idle')
  assert.deepEqual(p.completed, [key.turnId])
})

test('synchronous playing on PCM and idle on validated end produce exactly one completion', () => {
  const p = new Playback()
  const key = p.begin()
  p.onSend = end => p.observe(end ? 'idle' : 'playing')
  p.audio(key)
  p.end(key)
  p.observe('idle')
  assert.deepEqual(p.completed, [key.turnId])
})

test('a refused first packet never opens an SDK stream', () => {
  const p = new Playback()
  const key = p.begin()
  p.sdkId = null
  assert.throws(() => p.audio(key))
  assert.equal(p.turn.hasAudio, false)
  assert.throws(() => p.end(key))
  assert.deepEqual(p.frames, [[4, false]])
})

test('SDK conversation ID must remain stable across audio chunks', () => {
  const p = new Playback()
  const key = p.begin()
  p.audio(key)
  p.observe('playing')
  p.sdkId = 'different'
  assert.throws(() => p.audio(key))
  assert.equal(p.interrupt(), key.turnId)
  p.end(key)
  assert.deepEqual(p.completed, [])
  assert.deepEqual(p.frames, [[4, false], [4, false]])
})

test('a failed terminal send cannot commit even if it synchronously reports idle', () => {
  for (const id of [null, 'different']) {
    const p = new Playback()
    const key = p.begin()
    p.audio(key)
    p.observe('playing')
    p.sdkId = id
    p.onSend = end => { if (end) p.observe('idle') }
    assert.throws(() => p.end(key))
    p.observe('idle')
    assert.deepEqual(p.completed, [])
  }
})

test('reset rejects all old session packets even if their turn ID matches the new one', () => {
  const p = new Playback()
  const old = p.begin()
  p.audio(old)
  p.observe('playing')
  p.turn.reset()
  const next = p.begin()
  assert.notEqual(next.sessionId, old.sessionId)
  assert.notEqual(next.turnId, old.turnId)
  p.observe('idle')
  for (const stale of [old, { ...next, sessionId: old.sessionId }, { ...next, turnId: old.turnId }]) {
    assert.equal(p.audio(stale), false)
    p.end(stale)
  }
  assert.equal(p.turn.id, next.turnId)
  assert.deepEqual(p.frames, [[4, false]])
  assert.deepEqual(p.completed, [])
})

test('three interrupts before audio, during streaming and after turn_end do not poison the next turn', () => {
  const p = new Playback()
  const cancelled: Key[] = []
  for (let i = 0; i < 3; i++) {
    const key = p.begin()
    p.sdkId = 'sdk-' + i
    if (i > 0) {
      p.audio(key)
      p.observe('playing')
    }
    if (i === 2) p.end(key)
    assert.equal(p.interrupt(), key.turnId)
    assert.equal(p.turn.id, null)
    assert.equal(p.turn.hasAudio, false)
    assert.equal(p.interrupt(), null)
    cancelled.push(key)
  }
  const valid = p.begin()
  p.sdkId = 'sdk-3'
  p.audio(valid)
  p.observe('playing')
  for (const key of cancelled) {
    assert.equal(p.audio(key), false)
    p.end(key)
  }
  assert.equal(p.turn.isClosed, false)
  assert.deepEqual(p.completed, [])
  p.end(valid)
  p.observe('idle')
  assert.deepEqual(p.completed, [valid.turnId])
  assert.deepEqual(p.frames, [[4, false], [4, false], [0, true], [4, false], [0, true]])
})
