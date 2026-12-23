import type { BackendConfig } from '../types'

// Network payloads and SDK exceptions may contain credentials or user content.
// Only these local messages and recognized configuration names can reach errors.
const copy = {
  config: '本地配置缺失或无效。请检查服务端配置后重新连接。',
  backend: '无法连接本地陪练服务。请确认服务已启动，再重新连接。',
  token: '数字人会话凭证已失效或过期。请重新连接以获取新凭证。',
  sdk_init: '数字人初始化失败，尚未进入对话。请检查网络与浏览器后重新连接。',
  sdk_init_timeout: '数字人初始化超时，尚未进入对话。请检查网络后重新连接，若仍在等待可刷新页面。',
  sdk: '数字人连接失败或已断开。请检查网络后重新连接。',
  resource: '数字人资源加载失败或超时。请检查网络与形象配置后重新连接。',
  first_frame: '等待数字人首帧超时。请检查浏览器硬件加速与网络后重新连接。',
  render: '浏览器未能渲染数字人。请开启硬件加速或换用支持 WebGL 2 的浏览器。',
  socket: '对话连接已断开或连接超时。请确认本地服务正常后重新连接。',
  playback: '数字人播放异常或未按时结束。请检查声音设置后重新连接。',
  mic: '麦克风未开启。请在浏览器地址栏允许麦克风访问，确认设备可用后重试。',
  dictation: '浏览器听写不可用。请检查网络与麦克风权限，或切换到自由开口。',
  rate_limit: '请求过于频繁，服务正在限流。请稍后再试。',
  quota: '服务额度不足。请检查可用的免费额度。',
  timeout: '等待服务响应超时。请检查网络后重试。',
  permission: '服务拒绝访问。请检查凭据和模型使用权限。',
  network: '服务网络连接中断。请检查网络后重试。',
  unavailable: '服务暂时不可用。请稍后再试。',
  partial: '这次回复没有播完。请稍后重试。',
} as const

export type Problem = keyof typeof copy
export class ConnectionIssue extends Error {
  constructor(readonly kind: Problem, hint = '') {
    super(copy[kind] + hint)
  }
}

export function sdkIssue(error: unknown, fallback: Problem = 'sdk') {
  const code = (error as { code?: string } | null)?.code
  switch (code) {
    case 'sessionTokenInvalid': case 'sessionTokenExpired': case 'sessionTimeout':
      return new ConnectionIssue('token')
    case 'insufficientBalance': return new ConnectionIssue('quota')
    case 'concurrentLimitExceeded': return new ConnectionIssue('rate_limit')
    case 'renderNotSupported': case 'renderInitFailed': case 'renderBlankCanvas':
      return new ConnectionIssue('render')
    case 'failedToDownloadAvatarAssets': case 'avatarIDUnrecognized':
    case 'failedToFetchAvatarMetadata': case 'invalidAvatarMetadata': case 'unsupportedAvatarAsset':
      return new ConnectionIssue('resource')
    case 'audioContextNotInitialized': case 'playbackStartFailed': case 'playbackInitFailed':
      return new ConnectionIssue('playback')
    default: return error instanceof ConnectionIssue ? error : new ConnectionIssue(fallback)
  }
}

export function serviceIssue(reason: unknown, fallback: Problem = 'unavailable') {
  switch (reason) {
    case 'config': case 'missing_key': return new ConnectionIssue('config')
    case 'invalid_token': return new ConnectionIssue('token')
    case 'permission': case 'rate_limit': case 'quota': case 'timeout':
    case 'network': case 'partial': case 'unavailable': return new ConnectionIssue(reason)
    case 'cooldown': return new ConnectionIssue('rate_limit')
    default: return new ConnectionIssue(fallback)
  }
}

// Keep the actual machine-readable failure for timing exports, while rejecting
// arbitrary vendor strings (including URLs or error bodies).
const knownReasons = new Set([
  'cancelled', 'timeout', 'permission', 'quota', 'rate_limit', 'network', 'unavailable',
  'invalid', 'empty', 'partial', 'missing_key', 'cooldown', 'config', 'invalid_token',
])
export function failureReason(raw: unknown) {
  return typeof raw === 'string' && knownReasons.has(raw) ? raw : 'unavailable'
}

const visibleNames = new Set([
  'SPATIUS_APP_ID', 'SPATIUS_API_KEY', 'SPATIUS_AVATAR_ID', 'SPATIUS_REGION',
  'DASHSCOPE_API_KEY', 'DASHSCOPE_API_HOST', 'DASHSCOPE_LLM_MODEL', 'DASHSCOPE_TTS_MODEL',
  'DASHSCOPE_API_KEY 或 GEMINI_API_KEY', 'DASHSCOPE_ASR_MODEL', 'GEMINI_TTS_MODEL',
  'GEMINI_API_KEY', 'GEMINI_LLM_MODEL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'SERVER_PORT',
])

function text(value: unknown) { return typeof value === 'string' && !!value.trim() }

export function defaultsFor(config: BackendConfig) {
  const names = [config?.missing, config?.invalid].flatMap(group => Array.isArray(group) ? group : [])
  const teacher = Array.isArray(config?.characters)
    ? config.characters.find(item => item?.id === config.avatarId) : undefined
  const scenario = config?.scenarios?.[0]
  if (config?.ready === false || names.length || !text(config?.appId) || !text(config?.avatarId) ||
      config.sampleRate !== 24000 || !teacher || !scenario ||
      !Array.isArray(config.scenarios) || config.scenarios.some(s =>
        !text(s?.id) || !text(s.title) || !Array.isArray(s.quickPrompts) || !s.quickPrompts.every(text)) ||
      config.characters.some(c => !text(c?.id) || !text(c.name))) {
    const known = [...new Set(names.filter(name => visibleNames.has(name)))]
    throw new ConnectionIssue('config', known.length ? ' 请核对 ' + known.join('、') + '。' : '')
  }
  return { teacher, scenario }
}

export function parseToken(value: { sessionToken?: string; expiredAt?: string }, now = Date.now()) {
  const expiration = typeof value?.expiredAt === 'string' ? Date.parse(value.expiredAt) : NaN
  if (typeof value?.sessionToken !== 'string' || !value.sessionToken.trim() ||
      !Number.isFinite(expiration) || expiration <= now) throw new ConnectionIssue('token')
  return { token: value.sessionToken, expiration }
}

// AvatarKit is a singleton. cleanup() resets its state but cannot abort a
// running initialize(). Drain that call before beginning a fresh SDK session.
export class SdkLifecycle {
  private pending?: Promise<void>
  private active = false

  constructor(private cleanup: () => void) {}

  async initialize(start: () => Promise<void>, signal: AbortSignal) {
    while (this.pending) await this.pending.catch(() => {})
    if (signal.aborted) return
    this.active = true
    try {
      this.pending = start()
      await this.pending
    } finally {
      this.pending = undefined
      if (signal.aborted) this.release()
    }
  }

  release() {
    if (this.pending || !this.active) return
    this.active = false
    try { this.cleanup() } catch {}
  }
}

// Bound non-cancellable SDK promises too. The caller must release its own
// resources on timeout and check the generation before touching the UI.
export function bounded<T>(operation: Promise<T>, ms: number, signal: AbortSignal, kind: Problem) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => finish(() => reject(new ConnectionIssue(kind))), ms)
    function finish(done: () => void) {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      done()
    }
    function cancel() { finish(() => reject(new DOMException('Cancelled', 'AbortError'))) }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    operation.then(value => finish(() => resolve(value)), error => finish(() => reject(error)))
  })
}

export async function requestJson<T>(path: '/api/config' | '/api/session-token', signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
  const request = new AbortController()
  const read = async () => {
    const res = await fetch(path, {
      cache: 'no-store', signal: request.signal,
      ...(path === '/api/session-token' && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }),
    })
    let json
    try { json = await res.json() } catch { json = null }
    if (!res.ok) {
      const fallback = res.status === 429 ? 'rate_limit'
        : res.status === 401 || res.status === 403 ? 'permission' : 'backend'
      throw serviceIssue(json?.code, fallback)
    }
    if (!json || typeof json !== 'object') throw new ConnectionIssue(path === '/api/config' ? 'config' : 'token')
    return json as T
  }
  try { return await bounded(read(), 12000, signal, 'timeout') }
  finally { request.abort() }
}
