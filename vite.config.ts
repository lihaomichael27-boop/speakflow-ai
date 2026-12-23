import { characters } from './server/coaches'
import { SCENARIOS } from './server/scenarios'
import { existsSync, readFileSync } from 'node:fs'
import dotenv from 'dotenv'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { avatarkitVitePlugin } from '@spatius/avatarkit/vite'
import { localPorts } from './server/ports'

// The visual review needs only the public catalogue. No backend or credentials.
const catalogue: Plugin = {
  name: 'local-practice-preview',
  configureServer(server) {
    server.middlewares.use('/api/config', (req, res) => {
      if (req.method !== 'GET') { res.writeHead(405).end(); return }
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        appId: 'offline', avatarId: characters[0].id, characters, sampleRate: 24000,
        scenarios: SCENARIOS.map(({ systemPrompt, ...publicFields }) => publicFields),
        region: 'auto', serverPort: 0, llmModel: null, ttsModel: null, offline: true, stage: 'P3',
      }))
    })
    server.middlewares.use('/api', (_, res) => { res.writeHead(404).end() })
  },
}

// Read only the port settings for the local proxy. Never expose server .env
// values (including unexpected VITE_* entries) to client bundles.
export default defineConfig(({ command }) => {
  const offline = command === 'serve' && process.env.SPEAKFLOW_OFFLINE_REVIEW === '1'
  const file = !offline && command === 'serve' && existsSync('.env') ? dotenv.parse(readFileSync('.env')) : {}
  const { serverPort, webPort } = localPorts({
    SERVER_PORT: process.env.SERVER_PORT ?? file.SERVER_PORT,
    WEB_PORT: process.env.WEB_PORT ?? file.WEB_PORT,
  })
  const target = 'http://127.0.0.1:' + serverPort
  return {
    plugins: [react(), offline ? catalogue : avatarkitVitePlugin()],
    define: { 'import.meta.env.VITE_OFFLINE_REVIEW': JSON.stringify(String(offline)) },
    ...(offline ? { resolve: { alias: { '@spatius/avatarkit': '/src/noAvatar.ts' } } } : {}),
    // Both launchers can run concurrently without invalidating the other
    // server's optimized dependencies or HMR import URLs.
    cacheDir: offline ? 'node_modules/.vite-review' : 'node_modules/.vite',
    envDir: false, envPrefix: [],
    server: {
      host: '127.0.0.1', port: webPort, strictPort: true, cors: false,
      headers: { 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' },
      fs: { strict: true, deny: ['.env', '.env.*', '**/.env*', '*.{crt,pem,key}', '**/.git/**', '**/.npmrc'] },
      // Keep the original Host and Origin for the backend's exact checks.
      proxy: offline ? undefined : {
        '^/api/': { target, configure(proxy) {
          proxy.on('proxyReq',(upstream,req,res)=>{
            if (req.url==='/api/rehearsal'||req.url==='/api/translate') res.once('close',()=>{
              if (!res.writableEnded) upstream.destroy()
            })
          })
        } },
        '^/ws/coach$': { target, ws: true },
      },
    },
    preview: { host: '127.0.0.1', port: webPort, strictPort: true, cors: false },
  }
})

