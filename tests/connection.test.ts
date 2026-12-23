import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BackendConfig } from '../src/types.js'
import {
  bounded, ConnectionIssue, defaultsFor, failureReason, parseToken, requestJson,
  SdkLifecycle, sdkIssue, serviceIssue,
} from '../src/utils/connection.js'

const fixture: BackendConfig = {
  appId: 'app', region: 'auto', avatarId: 'second', sampleRate: 24000,
  llmModel: null, ttsModel: null, serverPort: 8090,
  ready: true, missing: [], invalid: [],
  characters: ['first', 'second'].map(id => ({ id, gender: 'female', role: 'Teacher', name: id })),
  scenarios: [{ id: 'daily_talk', title: 'Daily', badge: '', description: '', greeting: '', quickPrompts: [] }],
}
const secret = 'UNSAFE_TEST_DETAIL'
const isIssue = (kind: string) => (error: unknown) =>
  error instanceof ConnectionIssue && error.kind === kind && !error.message.includes(secret)

function pending<T>() {
  let complete!: (value: T) => void
  const promise = new Promise<T>(resolve => { complete = resolve })
  return { promise, complete }
}

test('uses the configured avatar and rejects malformed or incomplete server configuration', () => {
  assert.equal(defaultsFor(fixture).teacher.id, 'second')
  assert.equal(defaultsFor(fixture).scenario.id, 'daily_talk')
  for (const invalid of [
    { ready: false }, { appId: ' ' }, { appId: 3 }, { avatarId: 'unknown' }, { sampleRate: 16000 },
    { characters: [] }, { scenarios: [] }, { scenarios: [{ id: 'x' }] }, { missing: [secret] },
  ]) {
    assert.throws(() => defaultsFor({ ...fixture, ...invalid } as BackendConfig), isIssue('config'))
  }
})

test('shows only whitelisted variable names, including the alternative key group', () => {
  const missing = ['DASHSCOPE_API_KEY 或 GEMINI_API_KEY']
  const invalid = ['GEMINI_TTS_MODEL', 'DASHSCOPE_ASR_MODEL']
  assert.throws(() => defaultsFor({ ...fixture, missing, invalid: [...invalid, secret] }), error =>
    isIssue('config')(error) && [...missing, ...invalid].every(name => String(error).includes(name)))
})

test('rejects blank tokens, invalid dates and expired tokens before initializing the SDK', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const expiredAt = new Date(now + 1000).toISOString()
  assert.deepEqual(parseToken({ sessionToken: 'fixture', expiredAt }, now),
    { token: 'fixture', expiration: now + 1000 })
  for (const token of [
    {}, { sessionToken: ' ', expiredAt }, { sessionToken: secret, expiredAt: 'invalid' },
    { sessionToken: secret, expiredAt: new Date(now).toISOString() },
    { sessionToken: secret, expiredAt: new Date(now - 1).toISOString() },
  ]) assert.throws(() => parseToken(token, now), isIssue('token'))
})

test('only recognized SDK and service error codes are exposed', () => {
  for (const [code, kind] of [
    ['sessionTokenExpired', 'token'], ['sessionTokenInvalid', 'token'], ['sessionTimeout', 'token'],
    ['failedToDownloadAvatarAssets', 'resource'], ['concurrentLimitExceeded', 'rate_limit'],
    ['renderBlankCanvas', 'render'], ['playbackStartFailed', 'playback'], [secret, 'sdk'],
  ]) assert.ok(isIssue(kind)(sdkIssue({ code, message: secret })))
  for (const [raw, kind] of [
    ['invalid_token', 'token'], ['missing_key', 'config'], ['cooldown', 'rate_limit'],
    ['permission', 'permission'], ['quota', 'quota'], ['network', 'network'], [secret, 'unavailable'],
  ]) {
    const reason = failureReason(raw)
    assert.equal(reason, raw === secret ? 'unavailable' : raw)
    assert.ok(isIssue(kind)(serviceIssue(reason)))
  }
})

test('same-origin config and token calls bypass cache and sanitize vendor errors', async t => {
  const replies = [
    new Response(JSON.stringify(fixture)),
    new Response(JSON.stringify({ code: 'invalid_token', error: secret }), { status: 403 }),
    new Response(secret, { status: 429 }),
    new Response(secret),
  ]
  const calls: Array<{ path: string; method: string }> = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(init.cache, 'no-store')
    assert.equal(init.signal?.aborted, false)
    calls.push({ path, method: init.method ?? 'GET' })
    return replies.shift()
  })
  const { signal } = new AbortController()
  assert.deepEqual(await requestJson('/api/config', signal), fixture)
  await assert.rejects(requestJson('/api/session-token', signal), isIssue('token'))
  await assert.rejects(requestJson('/api/session-token', signal), isIssue('rate_limit'))
  await assert.rejects(requestJson('/api/config', signal), isIssue('config'))
  assert.deepEqual(calls, ['GET', 'POST', 'POST', 'GET'].map(method => ({
    path: method === 'GET' ? '/api/config' : '/api/session-token', method,
  })))
})

test('aborting the session aborts pending fetch and prevents subsequent requests', async t => {
  let requests = 0
  let aborted = 0
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', (_: string, init: RequestInit) => new Promise((_, reject) => {
    requests++
    init.signal?.addEventListener('abort', () => { aborted++; reject(new Error(secret)) })
  }))
  const response = requestJson('/api/config', controller.signal)
  controller.abort()
  await assert.rejects(response, { name: 'AbortError' })
  await assert.rejects(requestJson('/api/session-token', controller.signal), { name: 'AbortError' })
  assert.equal(requests, 1)
  assert.equal(aborted, 1)
})

test('bounded operations settle once on completion, timeout or cancellation despite late results', async () => {
  const controller = new AbortController()
  const frame = pending<void>()
  const permission = pending<void>()
  assert.equal(await bounded(Promise.resolve('ok'), 100, controller.signal, 'sdk'), 'ok')
  const expired = bounded(frame.promise, 2, controller.signal, 'first_frame')
  await assert.rejects(expired, isIssue('first_frame'))
  frame.complete()
  await assert.rejects(expired, isIssue('first_frame'))
  const cancelled = bounded(permission.promise, 500, controller.signal, 'mic')
  controller.abort()
  permission.complete()
  await assert.rejects(cancelled, { name: 'AbortError' })
  await assert.rejects(bounded(Promise.resolve(), 10, controller.signal, 'sdk'), { name: 'AbortError' })
})

test('SDK retry waits for late initialization to finish, then cleans up exactly once before restarting', async () => {
  const log: string[] = []
  const sdk = new SdkLifecycle(() => log.push('cleanup'))
  const old = new AbortController()
  const delayed = pending<void>()
  const startup = sdk.initialize(() => { log.push('old'); return delayed.promise }, old.signal)
  old.abort()
  sdk.release()
  const queued = new AbortController()
  const skipped = sdk.initialize(async () => { log.push('aborted') }, queued.signal)
  queued.abort()
  const retry = sdk.initialize(async () => { log.push('new') }, new AbortController().signal)
  assert.deepEqual(log, ['old'])
  delayed.complete()
  await Promise.all([startup, skipped, retry])
  assert.deepEqual(log, ['old', 'cleanup', 'new'])
  sdk.release()
  sdk.release()
  assert.deepEqual(log, ['old', 'cleanup', 'new', 'cleanup'])
})
