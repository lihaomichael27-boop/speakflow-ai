import http from 'node:http'
import express from 'express'
import { WebSocketServer } from 'ws'
import { getEnvConfig, readiness } from './config.js'
import { getInvalidModelFields, getModelSummary } from './models.js'
import { createRehearsalHandler } from './rehearsal.js'
import { createTranslationHandler } from './translation.js'
import type { localPorts } from './ports.js'

type Ports = ReturnType<typeof localPorts>
type Character = { id: string; name: string; role: string; gender: 'male' | 'female' }
type PublicData = {
  characters: () => Character[]
  scenarios: { id: string; title: string }[]
  sampleRate: number
  cachedGreetings: () => number
}

// Browser traffic goes through Vite with the original Host. Direct loopback
// GETs allow a local health probe without opening token issuance to other sites.
function allowed(req: http.IncomingMessage, ports: Ports, socket = false) {
  const { host, origin } = req.headers
  if (!host || req.headers['sec-fetch-site'] === 'cross-site') return false
  const local = (port: number) => host === '127.0.0.1:' + port || host === 'localhost:' + port
  if (!socket && req.method === 'GET' && origin === undefined) {
    return local(ports.serverPort) || local(ports.webPort)
  }
  return local(ports.webPort) && origin === 'http://' + host
}

function extractToken(data: Record<string, any>) {
  for (const key of ['sessionToken','sessionKey','token']) {
    for (const value of [data?.[key], data?.data?.[key]]) {
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
}

const errors = {
  config: '服务配置未就绪，请检查本机配置并重启服务。',
  permission: '数字人服务未授权，请核对本机配置与账号权限。',
  quota: 'Spatius 可用额度不足，请在额度恢复后重新连接。',
  rate_limit: '数字人服务暂时限流，请稍后再试。',
  timeout: '获取数字人会话超时，请检查网络后重试。',
  network: '无法连接数字人服务，请检查网络后重试。',
  invalid_token: '数字人会话无效，请重新连接。',
  unavailable: '数字人服务暂时不可用，请稍后重试。',
}

export function createLocalServer(ports: Ports, data: PublicData) {
  function runtime() {
    const models = getModelSummary()
    return {
      ...readiness(getInvalidModelFields(), models.primaryOnly), ...models,
      serverPort: ports.serverPort, webPort: ports.webPort, sampleRate: data.sampleRate,
    }
  }
  const app = express()
  app.disable('x-powered-by')
  app.disable('etag')
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff' })
    if (!allowed(req, ports)) { res.status(403).end(); return }
    next()
  })
  app.get('/api/health', (_req, res) => {
    const status = runtime()
    res.json({ ok: status.ready, ...status, cachedGreetings: data.cachedGreetings() })
  })
  app.get('/api/config', (_req, res) => {
    const cfg = getEnvConfig()
    res.json({
      ...runtime(), appId: cfg.spatiusAppId, avatarId: cfg.spatiusAvatarId, region: cfg.spatiusRegion,
      characters: data.characters(), scenarios: data.scenarios,
    })
  })
  app.post('/api/rehearsal', createRehearsalHandler())
  app.post('/api/translate', createTranslationHandler())
  app.post('/api/session-token', async (_req, res) => {
    const fail = (status: number, code: keyof typeof errors) => {
      if (!res.destroyed && !res.headersSent) res.status(status).json({ code, error: errors[code] })
    }
    if (!runtime().ready) return fail(503, 'config')
    const cfg = getEnvConfig()
    const expireAt = Math.floor(Date.now() / 1000) + 55 * 60
    const region = cfg.spatiusRegion === 'auto' ? 'us-west' : cfg.spatiusRegion
    const endpoint = 'https://console.' + region + '.spatius.ai/v1/console/session-tokens'
    const task = new AbortController()
    const deadline = setTimeout(() => task.abort(), 10_000)
    const disconnected = () => task.abort()
    res.once('close', disconnected)
    try {
      const upstream = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: task.signal,
        headers: { 'X-Api-Key': cfg.spatiusApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expireAt, modelVersion: '' }),
      })
      if (!upstream.ok) {
        // Treat an explicit quota code separately from transient throttling.
        // Never forward a provider error body, even if it contains no code.
        const data = await upstream.json().catch(() => null)
        const code = data?.error?.code ?? data?.code
        if (upstream.status === 402 || (typeof code === 'string' &&
            /^(?:insufficient[_-]?(?:balance|quota)|quota[_-]?(?:exceeded|exhausted))$/i.test(code))) {
          return fail(402, 'quota')
        }
        if ([401, 403].includes(upstream.status)) return fail(403, 'permission')
        if (upstream.status === 429) return fail(429, 'rate_limit')
        if ([408, 504].includes(upstream.status)) return fail(504, 'timeout')
        return fail(502, 'unavailable')
      }
      const payload = await upstream.json()
      const token = extractToken(payload)
      if (!token || token === cfg.spatiusApiKey) return fail(502, 'invalid_token')
      if (res.destroyed) return
      res.json({ sessionToken: token, expiredAt: new Date(expireAt * 1000).toISOString(),
        avatarId: cfg.spatiusAvatarId, region: cfg.spatiusRegion })
    } catch (e) {
      if (task.signal.aborted) fail(504, 'timeout')
      else if (e instanceof SyntaxError) fail(502, 'invalid_token')
      else fail(502, 'network')
    } finally {
      clearTimeout(deadline)
      res.off('close', disconnected)
    }
  })
  app.use((_req, res) => { res.status(404).end() })
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (!res.headersSent) res.status(500).json({ code: 'unavailable', error: errors.unavailable })
    else res.end()
  })
  const server = http.createServer(app)
  const wss = new WebSocketServer({
    server, path: '/ws/coach', maxPayload: 2 * 1024 * 1024,
    verifyClient: ({ req }: { req: http.IncomingMessage }) => allowed(req, ports, true) && runtime().ready,
  })
  return { server, wss }
}
