import https from 'node:https'
import crypto from 'node:crypto'
import { WebSocket } from 'ws'
import { getDashScopeHost } from './config.js'
import { getModelPlan } from './models.js'

// Keep transport connections reusable without issuing speculative model requests.
const directDomesticAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 24,
  keepAliveMsecs: 45000,
})

const DS_CHAT_PATH = '/compatible-mode/v1/chat/completions'

function resolveWsInferenceUrl(): string {
  return ['wss:', '', getDashScopeHost(), 'api-ws/v1/inference'].join('/')
}

function cleanText(raw: string): string {
  return raw
    .replace(/[*#_`~>[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// One task owns one socket. An idle pool would hold unclaimed sockets on
// cancellation, consume quota and possibly outlive the configured endpoint.
function acquireCosySocket(apiKey: string): WebSocket {
  return new WebSocket(resolveWsInferenceUrl(), {
    headers: { Authorization: `Bearer ${apiKey}` },
    handshakeTimeout: 3000,
  })
}

export async function transcribeViaDashScopeDirect(
  wavBuffer: Buffer,
  apiKey: string,
  signal: AbortSignal,
  model = getModelPlan().asr.find(c => c.provider === 'dashscope')?.model,
): Promise<string> {
  if (signal.aborted) throw new Error('ABORTED')
  if (!model) throw new Error('Invalid ASR model')
  const host = getDashScopeHost()
  const dataUri = `data:audio/wav;base64,${wavBuffer.toString('base64')}`
  const payload = JSON.stringify({
    model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: {
              data: dataUri,
              format: 'wav',
            },
          },
        ],
      },
    ],
  })

  let removeAbort: (() => void) | undefined
  const rawResp = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = https.request(
      {
        hostname: host,
        port: 443,
        path: DS_CHAT_PATH,
        method: 'POST',
        agent: directDomesticAgent,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.from(c)))
        res.on('error', reject)
        res.on('aborted', () => reject(new Error('Network response aborted')))
        res.on('end', () =>
          resolve({
            status: res.statusCode || 500,
            body: Buffer.concat(chunks).toString('utf-8'),
          }),
        )
      },
    )
    const onAbort = () => {
      req.destroy(new Error('ABORTED'))
      reject(new Error('ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbort = () => signal.removeEventListener('abort', onAbort)
    req.on('error', reject)
    req.setTimeout(5000, () => {
      req.destroy(new Error('DashScope ASR timeout'))
    })
    req.write(payload)
    req.end()
  }).finally(() => removeAbort?.())

  if (signal.aborted) throw new Error('ABORTED')
  if (rawResp.status < 200 || rawResp.status >= 300) {
    throw new Error(`DashScope ASR HTTP ${rawResp.status}: ${rawResp.body.slice(0, 140)}`)
  }

  const parsed = JSON.parse(rawResp.body)
  const content = parsed?.choices?.[0]?.message?.content
  const transcript =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(c => typeof c?.text === 'string' ? c.text : '').join(' ')
        : ''
  return transcript.trim()
}

export interface ChatHistoryItem {
  role: 'user' | 'model'
  text: string
}

// One request per invocation. The turn-level candidate policy lives in index.ts.
export async function streamDashScopeLlmDirect(
  systemPrompt: string,
  history: ChatHistoryItem[],
  userText: string,
  apiKey: string,
  model: string,
  signal: AbortSignal,
  onFirstToken: (modelUsed: string) => void,
  onSentence: (sentence: string, index: number) => void,
): Promise<{ fullText: string; modelUsed: string }> {
  if (signal.aborted) throw new Error('ABORTED')
  const payload = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      ...history.slice(-24).map((h) => ({
        role: h.role === 'model' ? 'assistant' : 'user',
        content: h.text,
      })),
      { role: 'user', content: userText },
    ],
    temperature: 0.55,
    max_tokens: 105,
    enable_thinking: false,
    stream: true,
  })

  return new Promise((resolve, reject) => {
    let settled = false
    let sse = ''
    let text = ''
    let pending = ''
    let count = 0
    const decoder = new TextDecoder()
    function finish(error?: Error) {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve({ fullText: cleanText(text), modelUsed: model })
    }
    function abort() {
      finish(new Error('ABORTED'))
      req.destroy()
    }
    function consume(line: string) {
      if (!line.startsWith('data:')) return
      const raw = line.slice(5).trim()
      if (!raw || raw === '[DONE]') return
      const obj = JSON.parse(raw)
      if (obj.error) throw new Error(String(obj.error.code || 'Invalid SSE response'))
      const choice = obj.choices?.[0]
      if (choice?.finish_reason === 'length') throw new Error('Truncated LLM response')
      const delta = choice?.delta?.content
      if (typeof delta !== 'string' || !delta || (!text && !delta.trim())) return
      if (!text) onFirstToken(model)
      text += delta
      pending += delta
      while (pending) {
        const match = pending.match(/^(.{10,}?[.?!;])\s+(.*)$/s)
        if (!match) break
        pending = match[2]
        const sentence = cleanText(match[1])
        if (sentence) onSentence(sentence, count++)
      }
    }
    const req = https.request({
      hostname: getDashScopeHost(), port: 443, path: DS_CHAT_PATH, method: 'POST',
      agent: directDomesticAgent,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const status = res.statusCode || 500
      res.on('error', finish)
      res.on('aborted', () => finish(new Error('Network response aborted')))
      if (status < 200 || status >= 300) {
        let detail = ''
        res.on('data', (c) => { if (detail.length < 512) detail += c })
        res.on('end', () => finish(new Error(`HTTP ${status}: ${detail.slice(0, 512)}`)))
        return
      }
      res.on('data', (chunk: Buffer) => {
        if (settled || signal.aborted) return
        const lines = (sse + decoder.decode(chunk, { stream: true })).split('\n')
        sse = lines.pop() || ''
        try {
          for (const line of lines) {
            if (settled || signal.aborted) return
            consume(line.trim())
          }
        } catch (error) {
          finish(error as Error)
          req.destroy()
        }
      })
      res.on('end', () => {
        if (settled || signal.aborted) return
        try {
          consume((sse + decoder.decode()).trim())
          const rest = cleanText(pending)
          if (rest) onSentence(rest, count++)
          finish()
        } catch (error) { finish(error as Error) }
      })
    })
    signal.addEventListener('abort', abort, { once: true })
    req.on('error', finish)
    req.setTimeout(5000, () => {
      finish(new Error('DashScope LLM timeout'))
      req.destroy()
    })
    req.write(payload)
    req.end()
  })
}

export async function streamCosyVoice24kDirect(
  text: string,
  isMale: boolean,
  apiKey: string,
  signal: AbortSignal,
  onPcmChunk: (chunk: Buffer, engineLabel: string) => void,
  acquireSocket: (apiKey: string) => WebSocket = acquireCosySocket,
  model = getModelPlan().tts.find(c => c.provider === 'dashscope')?.model,
): Promise<{ totalBytes: number; engineLabel: string }> {
  if (signal.aborted) throw new Error('ABORTED')
  const cleaned = cleanText(text)
  if (!cleaned) throw new Error('Empty speech')

  if (!model) throw new Error('Invalid TTS model')
  const voice = isMale ? 'longanyang' : 'loongava_v3'
  let emittedBytes = 0

  await new Promise<void>((resolve, reject) => {
    const taskId = crypto.randomUUID()
    const ws = acquireSocket(apiKey)

    let carryByte: Buffer | null = null
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      signal.removeEventListener('abort', onAbort)
      ws.removeListener('open', sendRunTask)
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
      } catch {}
      if (err) reject(err)
      else resolve()
    }

    let watchdog: NodeJS.Timeout = setTimeout(() => {
      if (emittedBytes === 0) {
        finish(new Error(`CosyVoice ${model} first-byte timeout`))
      }
    }, 3200)

    const sendRunTask = () => {
      if (settled || signal.aborted) return
      try {
        ws.send(
          JSON.stringify({
            header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
            payload: {
              input: {},
              task_group: 'audio',
              task: 'tts',
              function: 'SpeechSynthesizer',
              model,
              parameters: {
                text_type: 'PlainText',
                voice,
                format: 'pcm',
                sample_rate: 24000,
                language_hints: ['en'],
              },
            },
          }),
        )
      } catch (e: any) {
        finish(e instanceof Error ? e : new Error(String(e)))
      }
    }

    const onAbort = () => {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
              payload: { input: { directive: 'cancel' } },
            }),
          )
        }
      } catch {}
      finish(new Error('ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    ws.on('message', (data, isBinary) => {
      if (settled || signal.aborted) return
      if (isBinary) {
        let raw = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (carryByte) {
          raw = Buffer.concat([carryByte, raw])
          carryByte = null
        }
        if (raw.length % 2 !== 0) {
          carryByte = raw.subarray(raw.length - 1)
          raw = raw.subarray(0, raw.length - 1)
        }
        if (raw.length > 0) {
          if (emittedBytes === 0) {
            clearTimeout(watchdog)
            watchdog = setTimeout(() => finish(new Error('CosyVoice stream timeout')), 20000)
          }
          emittedBytes += raw.length
          onPcmChunk(Buffer.from(raw), `${model}:${voice}`)
        }
        return
      }

      try {
        const msg = JSON.parse(data.toString())
        if (msg?.header?.task_id && msg.header.task_id !== taskId) return
        const ev = msg?.header?.event
        if (ev === 'task-started') {
          ws.send(
            JSON.stringify({
              header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
              payload: { input: { text: cleaned } },
            }),
          )
          ws.send(
            JSON.stringify({
              header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
              payload: { input: {} },
            }),
          )
        } else if (ev === 'task-finished') {
          finish(!emittedBytes ? new Error('Empty PCM') : carryByte ? new Error('Truncated PCM') : undefined)
        } else if (ev === 'task-failed') {
          const code = String(msg?.header?.error_code || '')
          const emsg = String(msg?.header?.error_message || 'CosyVoice task-failed')
          finish(new Error(`${model} ${code}: ${emsg}`))
        }
      } catch (error) { finish(error as Error) }
    })

    ws.on('unexpected-response', (_req, res) => {
      if (settled || signal.aborted) return
      res.resume()
      finish(new Error(`CosyVoice WS HTTP ${res.statusCode}`))
    })

    ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
    ws.on('close', () => finish(new Error('CosyVoice socket closed before task completion')))

    if (ws.readyState === WebSocket.OPEN) {
      sendRunTask()
    } else {
      ws.once('open', sendRunTask)
    }
  })

  return { totalBytes: emittedBytes, engineLabel: `${model}:${voice}` }
}
