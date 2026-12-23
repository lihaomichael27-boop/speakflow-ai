// Real loopback HTTP and WS handshakes. Secrets are test sentinels and all token fetches are fake.
import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import http from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { localPorts } from '../server/ports.js'
import { getDashScopeHost } from '../server/config.js'

process.env.SPEAKFLOW_TEST = '1'
process.env.SPEAKFLOW_DEBUG = '0'
const { createCoachServer } = await import('../server/index.js')
const origin = 'http://127.0.0.1:5176'
const webHost = '127.0.0.1:5176'
const ports = { serverPort: 0, webPort: 5176 }
const { server, wss } = createCoachServer(ports)
const privateValue = 'fixture-private-sentinel'
let calls = 0
let response: () => Response | Promise<Response>
const logs: string[] = []
for (const kind of ['log','info','warn','debug','error'] as const) {
  mock.method(console, kind, (...args: unknown[]) => logs.push(JSON.stringify(args)))
}
mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
  calls++
  assert.equal(url, 'https://console.us-west.spatius.ai/v1/console/session-tokens')
  assert.equal(init.redirect, 'error')
  assert.equal(new Headers(init.headers).get('x-api-key'), privateValue)
  assert.ok(init.signal)
  return response()
})
before(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  assert.equal(address.address, '127.0.0.1')
  ports.serverPort = address.port
})
beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (/^(?:SPATIUS_|DASHSCOPE_|DEEPSEEK_|GEMINI_|SPEAKFLOW_PRIMARY_ONLY)/.test(name)) delete process.env[name]
  }
  Object.assign(process.env, {
    SPATIUS_APP_ID: 'app-fixture', SPATIUS_API_KEY: privateValue,
    DASHSCOPE_API_KEY: 'offline-dashscope', DASHSCOPE_LLM_MODEL: 'qwen-plus',
    DASHSCOPE_TTS_MODEL: 'cosyvoice-v2', SPATIUS_AVATAR_ID: 'custom-avatar-fixture',
  })
  calls = 0
  response = () => Response.json({ data: { sessionToken: 'test-session-value' } })
})
after(async () => {
  for (const socket of wss.clients) socket.terminate()
  wss.close()
  server.close()
  await once(server, 'close')
  assert.ok(!logs.join('').includes(privateValue))
  assert.ok(!logs.join('').includes('test-session-value'))
})

function probe(path: string, method = 'GET', headers: Record<string,string> = {}) {
  return new Promise<{status: number; body: any; headers: http.IncomingHttpHeaders}>((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: ports.serverPort, path, method, headers }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => {
        try {
          assert.ok(!raw.includes(privateValue) && !raw.includes('offline-dashscope'))
          assert.equal(res.headers['access-control-allow-origin'], undefined)
          assert.equal(res.headers['cache-control'], 'no-store')
          resolve({ status: res.statusCode!, headers: res.headers, body: raw ? JSON.parse(raw) : null })
        } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.end()
  })
}
const token = () => probe('/api/session-token','POST',{ host: webHost, origin })

test('ports are validated, distinct and configurable without a hidden fallback', () => {
  assert.deepEqual(localPorts({SERVER_PORT:'8801',WEB_PORT:'5588'}),{serverPort:8801,webPort:5588})
  assert.deepEqual(localPorts({}),{serverPort:8090,webPort:5173})
  for (const value of ['0','-1','8090.5','65536','abc','5173']) assert.throws(()=>localPorts({SERVER_PORT:value}))
})
test('only configured Bailian host forms can receive an API credential', () => {
  for (const value of ['https://dashscope.aliyuncs.com/', 'example.cn-beijing.maas.aliyuncs.com', 'dashscope-intl.aliyuncs.com']) {
    process.env.DASHSCOPE_API_HOST = value
    assert.match(getDashScopeHost(),/\.aliyuncs\.com$/)
  }
  for (const value of ['bad.invalid','http://dashscope.aliyuncs.com','a.maas.aliyuncs.com/b','invalid:443']) {
    process.env.DASHSCOPE_API_HOST = value
    assert.throws(getDashScopeHost)
  }
})
test('health and config share effective settings and custom default teacher, no model or token calls', async () => {
  const health = (await probe('/api/health')).body
  const config = (await probe('/api/config')).body
  assert.equal(health.ok, true)
  assert.equal(config.ready, true)
  assert.equal(config.avatarId,'custom-avatar-fixture')
  assert.ok(config.characters.some((c: { id:string })=>c.id===config.avatarId))
  for (const name of ['asrModel','llmModel','ttsModel','preferredModels','candidateModels','serverPort','webPort']) {
    assert.deepEqual(config[name],health[name])
  }
  assert.deepEqual(health.preferredModels,{asr:'qwen3-asr-flash',llm:'qwen-plus',tts:'cosyvoice-v2'})
  assert.ok(!JSON.stringify(config).includes('systemPrompt'))
  assert.equal(calls, 0)
})
test('missing and example credentials keep token issuance disabled without contacting an upstream', async () => {
  process.env.SPATIUS_APP_ID='your_spatius_app_id'
  process.env.SPATIUS_API_KEY=''
  process.env.DASHSCOPE_API_KEY='your_bailian_key'
  const health = (await probe('/api/health')).body
  assert.equal(health.ok,false)
  assert.equal(health.llmModel,null)
  assert.equal(health.missing.length,3)
  assert.equal((await probe('/api/config')).body.ready,false)
  assert.equal((await token()).body.code,'config')
  assert.equal(calls, 0)
})
test('invalid public settings cannot reflect server credentials via health or config', async () => {
  Object.assign(process.env,{SPATIUS_APP_ID:privateValue,SPATIUS_AVATAR_ID:privateValue,
    SPATIUS_REGION:'bad.invalid',DASHSCOPE_API_HOST:'bad.invalid',DASHSCOPE_LLM_MODEL:privateValue})
  for (const url of ['/api/health','/api/config']) {
    const result = (await probe(url)).body
    assert.equal(result.ready,false)
    assert.equal(result.invalid.length,5)
  }
  assert.equal((await token()).status,503)
  assert.equal(calls,0)
})
test('cross-origin, untrusted host, missing origin and preflight requests do not mint tokens', async () => {
  for (const headers of [{host:webHost},{host:'bad.invalid',origin},{host:webHost,origin:'http://localhost:5176'},
    {host:webHost,origin:'null'},{host:webHost, origin:'https://bad.invalid'}, {host:webHost, origin, 'sec-fetch-site':'cross-site'}]) {
    assert.equal((await probe('/api/session-token','POST',headers as Record<string,string>)).status,403)
  }
  assert.equal((await probe('/api/health','GET',{host:'bad.invalid'})).status,403)
  assert.equal((await probe('/api/config','GET',{host:webHost,origin:'https://bad.invalid'})).status,403)
  assert.equal((await probe('/api/session-token','OPTIONS',{host:webHost,origin:'https://bad.invalid'})).status,403)
  assert.equal(calls,0)
})
test('a local POST exposes only the short-lived token and public avatar details', async () => {
  const r = await token()
  assert.equal(r.status,200)
  assert.equal(r.body.sessionToken,'test-session-value')
  assert.ok(Date.parse(r.body.expiredAt)>Date.now())
  assert.equal(r.body.avatarId,'custom-avatar-fixture')
  assert.equal(calls,1)
})
for (const [status, expected] of [[401,'permission'],[403,'permission'],[429,'rate_limit'],[500,'unavailable'],[504,'timeout']] as const) {
  test('token HTTP '+status+' is mapped without returning provider details', async () => {
    response=()=>new Response(privateValue,{status})
    const result=await token()
    assert.equal(result.body.code,expected)
    assert.equal(calls,1)
  })
}
test('explicit quota failure is separate from 403 permission and 429 throttling, with no automatic retry', async () => {
  for (const status of [402,403,429]) {
    response=()=>Response.json({error:{code:status===402?'other':'insufficientBalance',detail:privateValue}},{status})
    const result=await token()
    assert.equal(result.status,402)
    assert.equal(result.body.code,'quota')
  }
  assert.equal(calls,3)
  response=()=>Response.json({sessionToken:'new-test-session'})
  assert.equal((await token()).body.sessionToken,'new-test-session')
  assert.equal(calls,4)
})
test('bad token payloads and network errors are sanitized and a new attempt recovers', async () => {
  for (const bad of [()=>new Response('broken '+privateValue),()=>Response.json({token:privateValue}),()=>Response.json({})]) {
    response=bad
    assert.equal((await token()).body.code,'invalid_token')
  }
  response=()=>{throw new Error(privateValue)}
  assert.equal((await token()).body.code,'network')
  response=()=>Response.json({sessionKey:'new-test-session'})
  assert.equal((await token()).body.sessionToken,'new-test-session')
})
function handshake(site?: string, host=webHost) {
  return new Promise<number>((resolve,reject) => {
    const socket = new WebSocket('ws://127.0.0.1:'+ports.serverPort+'/ws/coach', {
      headers:{host},origin:site,handshakeTimeout:2000,
    })
    socket.once('unexpected-response',(_req,res)=>{
      res.resume()
      socket.terminate()
      resolve(res.statusCode!)
    })
    socket.once('error',reject)
    socket.once('open',()=>{socket.close();resolve(101)})
  })
}
test('WebSocket requires matching Host, Origin and ready configuration',async()=>{
  assert.equal(await handshake(origin),101)
  for(const site of [undefined,'null','https://bad.invalid','http://127.0.0.1:5175']) {
    assert.equal(await handshake(site),401)
  }
  assert.equal(await handshake(origin,'bad.invalid'),401)
  process.env.SPATIUS_API_KEY=''
  assert.equal(await handshake(origin),401)
  assert.equal(calls,0)
})
