/// <reference types="vite/client" />
import { FinishedReview, ReviewBody } from './Review'
import { Journey, ownWords } from './utils/journey'
import { Icon, Portrait, Progress, Walkthrough, goals, lastStep, previewExample } from './Studio'
import { PracticeSettings, profile } from './PracticeSettings'
import { Captions } from './Captions'
import { PracticeTranslations } from './utils/translations'
import { History } from './History'
import { TimingPanel } from './TimingPanel'
import { serverFields, withPlayback } from './utils/timing'
import {
  bounded, ConnectionIssue, defaultsFor, failureReason, parseToken, requestJson,
  SdkLifecycle, sdkIssue, serviceIssue,
} from './utils/connection'
import { PlaybackTurn } from './utils/playbackTurn'
import { isSendShortcut, newPractice, practiceStats, recentRows } from './utils/practice'
import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  AvatarSDK,
  AvatarManager,
  AvatarView,
  DrivingServiceMode,
  LogLevel,
  type ConnectionState,
  type ConversationState,
} from '@spatius/avatarkit'
import type {
  BackendConfig,
  CharacterInfo,
  ScenarioInfo,
  ChatTurn,
  TurnMetrics,
} from './types'
import {
  SmartVoiceRecorder,
  arrayBufferToBase64,
  base64ToAlignedPcmBuffer,
} from './utils/audioPipeline'

const diagnostics = import.meta.env.DEV && new URLSearchParams(location.search).has('diagnostics')
type Engine = 'gemini_vad' | 'gemini_manual' | 'web_speech'
type Stage = 'idle' | 'listening' | 'submitted' | 'transcribing' | 'thinking' | 'speaking'
function resolveWsUrl(): string {
  const url = new URL('/ws/coach', window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

function formatNow(): string {
  return new Date().toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export default function App() {
  const [journey] = useState(()=>new Journey())
  const [,redrawMetrics] = useState(0)
  const [writing, setWriting] = useState(false)
  const [reading, setReading] = useState(false)
  const reviewDialog = useRef<HTMLDialogElement>(null)
  const reopenMic = useRef(false)
  const [reviewReady, setReviewReady] = useState(false)
  const [ended, setEnded] = useState(false)
  const [homeLoading, setHomeLoading] = useState(true)
  const [needsGesture, setNeedsGesture] = useState(false)
  const activePractice = useRef(false)
  const autoStart = useRef(false)
  const refreshConfig = useRef(false)
  const [config, setConfig] = useState<BackendConfig | null>(null)
  const [bootError, setBootError] = useState<ConnectionIssue | null>(null)
  const [notice, setNotice] = useState<ConnectionIssue | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [openingMic, setOpeningMic] = useState(false)
  const failed = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  const micOpening = useRef<AbortController | null>(null)
  const connectedCallback = useRef<(() => void) | null>(null)
  const expiration = useRef(0)
  const toastTimer = useRef<number | undefined>(undefined)
  const paused = useRef(false)
  const [sdkReady, setSdkReady] = useState(false)
  const [sdk] = useState(() => new SdkLifecycle(() => {
    try { AvatarManager.shared.clearAll?.() } finally { AvatarSDK.cleanup() }
  }))

  const [selectedChar, setSelectedChar] = useState<CharacterInfo | null>(null)
  const [selectedScenario, setSelectedScenario] = useState<ScenarioInfo | null>(null)

  const [loadProgress, setLoadProgress] = useState<number>(0)
  const [avatarLoading, setAvatarLoading] = useState<boolean>(false)
  const [firstFrameRendered, setFirstFrameRendered] = useState<boolean>(false)
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected' as ConnectionState)
  const [conversationState, setConversationState] = useState<ConversationState>('idle' as ConversationState)
  const [fps, setFps] = useState<number | null>(null)

  const [asrEngine, setAsrEngine] = useState<Engine>('gemini_vad')
  const [wsConnected, setWsConnected] = useState(false)
  const [micOpen, setMicOpen] = useState(false)
  const [manualCapturing, setManualCapturing] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const [captureSecs, setCaptureSecs] = useState(0)
  const [liveInterimText, setLiveInterimText] = useState('')
  const [pipelineStage, renderStage] = useState<Stage>('idle')
  const [interruption, setInterruption] = useState(false)
  const [muted, setMuted] = useState(false)
  const [starting, setStarting] = useState(false)
  const pipelineStageRef = useRef<Stage>('idle')
  const setPipelineStage = useCallback((stage: Stage) => {
    pipelineStageRef.current = stage
    renderStage(stage)
  }, [])

  const [turns, setTurns] = useState<ChatTurn[]>([])
  const [log, setLog] = useState(() => newPractice())
  const practiceRows = log.current
  const rows = useMemo(() => recentRows(log), [log])
  const evidence = useMemo(()=> ended || reading ? ownWords(turns,practiceRows) : [], [ended,reading,turns,practiceRows])
  const stats = useMemo(() => practiceStats(log), [log])
  const [remaining, setRemaining] = useState<number | null>(null)
  const updateTiming = useCallback((turnId: string, patch: Partial<TurnMetrics> | ((row: TurnMetrics) => TurnMetrics)) => {
    setLog(prev => ({ ...prev, current: prev.current.map(row => {
      if (row.turnId !== turnId || row.outcome !== 'pending') return row
      return typeof patch === 'function' ? patch(row) : { ...row, ...patch }
    }) }))
  }, [])
  const [typedInput, setTypedInput] = useState('')
  const [toastMsg, setToastMsg] = useState<string | null>(null)

  const stageHostRef = useRef<HTMLDivElement | null>(null)
  const avatarViewRef = useRef<AvatarView | null>(null)
  const captionTime = useCallback(() => avatarViewRef.current?.controller.getAudioTime?.() ?? 0, [])
  const wsRef = useRef<WebSocket | null>(null)
  const recorderRef = useRef<SmartVoiceRecorder | null>(null)
  const speechRecRef = useRef<any>(null)
  const micEpoch = useRef(0)
  const captureId = useRef<string | undefined>(undefined)
  const muteIntent = useRef(false)
  const connecting = useRef(false)
  const [playback] = useState(() => new PlaybackTurn())
  const convStateRef = useRef<ConversationState>('idle' as ConversationState)
  const sdkConnected = useRef(false)
  const lastVoiceAt = useRef<number | undefined>(undefined)
  const sdkIdleAt = useRef<number | undefined>(undefined)
  const receiving = useRef(false)
  const waitingForTranscript = useRef<{ id: string; send?: () => void } | null>(null)
  const playbackTimer = useRef<number | undefined>(undefined)
  const options = useRef({ scenario: selectedScenario, teacher: selectedChar, engine: asrEngine })


  function trace(event: string, info: Record<string, number | string | boolean> = {}) {
    if (!diagnostics) return
    console.debug('[SpeakFlow]', {
      event, atMs: Math.round(performance.now()), turnId: captureId.current ?? playback.id,
      stage: pipelineStageRef.current, ...info,
    })
  }

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => {
      setToastMsg((prev) => (prev === msg ? null : prev))
    }, 5000)
  }, [])

  function sendControl(type: 'interrupt' | 'playback_end', turnId: string) {
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type, sessionId: playback.sessionId, turnId })) }
      catch { failSession(new ConnectionIssue('socket')) }
    }
  }

  function playbackCompleted(id?: string) {
    if (!id) return
    clearTimeout(playbackTimer.current)
    updateTiming(id, { stoppedAt: sdkIdleAt.current, outcome: 'completed' })
    recorderRef.current?.expectFollowUp()
    sendControl('playback_end', id)
    trace('playback_end', { turnId: id })
    if (pipelineStageRef.current === 'speaking') setPipelineStage('idle')
  }

  function configure(ws: WebSocket) {
    const { scenario, teacher } = options.current
    try {
      ws.send(JSON.stringify({
        type: 'configure', sessionId: playback.sessionId,
        scenarioId: scenario?.id, teacherId: teacher?.id, isMale: teacher?.gender === 'male',
      }))
    } catch { failSession(new ConnectionIssue('socket')) }
  }

  const triggerInterrupt = useCallback((fromMic = false, userInitiated = true) => {
    // Detach first. interrupt() can re-enter onConversationState before returning.
    clearTimeout(playbackTimer.current)
    const id = playback.cancel()
    if (id && fromMic && userInitiated) journey.event('interrupt')
    if (id) updateTiming(id, { outcome: userInitiated ? 'interrupted' : 'failed' })
    waitingForTranscript.current = null
    recorderRef.current?.resetPlaybackReference()
    const started = performance.now()
    let stopped = true
    try {
      avatarViewRef.current?.controller.interrupt()
    } catch {
      stopped = false
      failSession(new ConnectionIssue('playback'))
    }
    if (id) {
      sendControl('interrupt', id)
      trace('interrupt', {
        turnId: id, fromMic, sdkCallMs: performance.now() - started, returned: stopped,
      })
      if (stopped && userInitiated) {
        setTurns(prev => prev.map(t => t.turnId === id && t.role === 'assistant'
          ? { ...t, interrupted: true } : t))
      }
    }
    setInterruption(!!id && stopped && fromMic)
    convStateRef.current = 'idle' as ConversationState
    setConversationState('idle' as ConversationState)
    if (pipelineStageRef.current !== 'listening') setPipelineStage('idle')
  }, [playback, setPipelineStage, showToast, updateTiming])

  function releaseAvatar() {
    const view = avatarViewRef.current
    avatarViewRef.current = null
    sdkConnected.current = false
    connectedCallback.current = null
    if (!view) return
    try { view.controller.close() } catch {}
    try { view.dispose() } catch {}
  }

  function releaseSession() {
    lifetime.current?.abort()
    lifetime.current = null
    clearTimeout(playbackTimer.current)
    clearTimeout(toastTimer.current)
    const socket = wsRef.current
    wsRef.current = null
    try { socket?.close() } catch {}
    playback.reset()
    releaseAvatar()
    sdk.release()
    expiration.current = 0
  }

  function countConnectionIssue(error: ConnectionIssue) {
    if (['network','socket','timeout'].includes(error.kind)) journey.event('network_error')
  }

  function stopSession(error?: ConnectionIssue) {
    journey.pause(performance.now())
    if (error) countConnectionIssue(error)
    reopenMic.current = false
    reviewDialog.current?.close()
    setReading(false)
    // Invalidate callbacks before interrupt/close; both can synchronously report idle.
    lifetime.current?.abort()
    if (playback.id) {
      if (error) updateTiming(playback.id, { outcome: 'failed', reason: error.kind })
      triggerInterrupt(false, !error)
    }
    stopAllMicEngines()
    releaseSession()
    autoStart.current = false
    connecting.current = false
    paused.current = false
    setNeedsGesture(false)
    setStarting(false)
    setToastMsg(null)
    setNotice(null)
    setHomeLoading(false)
    setWsConnected(false)
    setConnectionState('disconnected' as ConnectionState)
    setConversationState('idle' as ConversationState)
    convStateRef.current = 'idle' as ConversationState
    setSdkReady(false)
    setAvatarLoading(false)
    setLoadProgress(0)
    setFps(null)
    setFirstFrameRendered(false)
    setPipelineStage('idle')
    setBootError(error ?? null)
  }

  function failSession(error: ConnectionIssue) {
    if (failed.current) return
    trace('connection_failed', { reason: error.kind })
    failed.current = true
    stopSession(error)
  }

  function clearPractice(kind:'start'|'restart'|'reconnect'|'scenario') {
    journey.begin(practiceRows,kind)
    setLog(previous => newPractice(previous))
    setTurns([])
    setTypedInput('')
  }

  function startPractice() {
    if (import.meta.env.VITE_OFFLINE_REVIEW === 'true') return
    if (activePractice.current || failed.current || !config || homeLoading) return
    activePractice.current = true
    autoStart.current = true
    clearPractice(ended ? 'restart' : 'start')
    playback.reset()
    setEnded(false)
    setReviewReady(true)
    setAvatarLoading(true)
  }

  function endPractice() {
    if (!activePractice.current) return
    activePractice.current = false
    // A transport error while sending the final interrupt cannot replace
    // an explicit end with a reconnect prompt.
    failed.current = true
    stopSession()
    journey.end(performance.now())
    failed.current = false
    setReviewReady(false)
    setEnded(true)
    setTurns(prev => prev.map(turn => turn.canReplay ? { ...turn, canReplay: false } : turn))
  }

  function goHome() {
    endPractice()
    setEnded(false)
  }

  function reconnect() {
    if (!failed.current) return
    failed.current = false
    refreshConfig.current = true
    setBootError(null)
    setHomeLoading(true)
    if (activePractice.current) {
      autoStart.current = true
      clearPractice('reconnect')
      setAvatarLoading(true)
    }
    setAttempt(n => n + 1)
  }

  function pauseInput(error: ConnectionIssue) {
    if (failed.current) return
    journey.pause(performance.now())
    countConnectionIssue(error)
    if (playback.id) triggerInterrupt()
    if (failed.current) return
    stopAllMicEngines()
    paused.current = true
    setNotice(error)
  }

  async function resumeInput() {
    if (!paused.current || failed.current || micOpening.current || !sdkConnected.current) return
    paused.current = false
    journey.resume(performance.now())
    setNotice(null)
    if (!muteIntent.current && (options.current.engine !== 'gemini_manual' || notice?.kind === 'mic')) {
      await activateSelectedMic(options.current.engine)
    }
  }

  // Read the local catalog on the home screen. A token and SDK resources
  // require an explicit start or a manual reconnect during practice.
  useEffect(() => {
    if (ended || (!reviewReady && config && !refreshConfig.current)) return
    const controller = new AbortController()
    lifetime.current = controller
    const { signal } = controller
    let expiryTimer: number | undefined
    const expire = () => {
      if (signal.aborted) return
      const ms = expiration.current - Date.now()
      if (ms <= 0) failSession(new ConnectionIssue('token'))
      else expiryTimer = window.setTimeout(expire, Math.min(ms, 2_147_483_647))
    }
    signal.addEventListener('abort', () => clearTimeout(expiryTimer), { once: true })
    ;(async () => {
      try {
        // Avoid duplicate requests from React's development effect probe.
        await Promise.resolve()
        if (signal.aborted) return
        const reload = !config || refreshConfig.current
        const cfg = reload ? await requestJson<BackendConfig>('/api/config', signal) : config
        if (signal.aborted) return
        if (reload) {
          const defaults = defaultsFor(cfg)
          refreshConfig.current = false
          const previous = options.current.teacher
          const matched = cfg.characters.find(item => item.id === previous?.id)
          if (activePractice.current && previous && !matched) {
            throw new ConnectionIssue('config', ' 之前的外教已不可用，请返回设置重新选择。')
          }
          const teacher = matched ?? defaults.teacher
          const scenario = cfg.scenarios.find(item => item.id === options.current.scenario?.id) ?? defaults.scenario
          options.current.teacher = teacher
          options.current.scenario = scenario
          setSelectedChar(teacher)
          setSelectedScenario(scenario)
          setConfig(cfg)
          setHomeLoading(false)
        }
        if (!reviewReady || !activePractice.current || import.meta.env.VITE_OFFLINE_REVIEW === 'true') return
        trace('token_request')
        const tokenData = await requestJson<{ sessionToken: string; expiredAt: string }>('/api/session-token', signal)
        if (signal.aborted) return
        const { token, expiration: until } = parseToken(tokenData)
        expiration.current = until
        expire()
        if (signal.aborted) return
        trace('sdk_init_start')
        await bounded(sdk.initialize(() => AvatarSDK.initialize(cfg.appId, {
          ...(cfg.region && cfg.region !== 'auto' ? { region: cfg.region } : {}),
          drivingServiceMode: DrivingServiceMode.direct,
          logLevel: LogLevel.off,
        }), signal), 15000, signal, 'sdk_init_timeout')
        if (signal.aborted) return
        AvatarSDK.setSessionToken(token)
        trace('sdk_ready')
        setSdkReady(true)
      } catch (error) {
        if (!signal.aborted) failSession(sdkIssue(error, expiration.current ? 'sdk_init' : 'backend'))
      }
    })()
    return () => controller.abort()
  }, [reviewReady, attempt, ended])

  useEffect(() => {
    const session = lifetime.current
    const host = stageHostRef.current
    if (!session || !sdkReady || !selectedChar || !host || session.signal.aborted) return
    const load = new AbortController()
    const { signal } = load
    const id = selectedChar.id
    let pending = true
    const cancel = () => {
      load.abort()
      if (pending) {
        pending = false
        try { AvatarManager.shared.cancelLoad?.(id) } catch {}
      }
    }
    session.signal.addEventListener('abort', cancel, { once: true })
    const mountCharacter = async () => {
      releaseAvatar()
      host.replaceChildren()
      setAvatarLoading(true)
      setLoadProgress(0)
      setFirstFrameRendered(false)
      setConnectionState('disconnected' as ConnectionState)
      setConversationState('idle' as ConversationState)
      setFps(null)
      convStateRef.current = 'idle' as ConversationState

      const mountDiv = document.createElement('div')
      mountDiv.style.width = '100%'
      mountDiv.style.height = '100%'
      host.appendChild(mountDiv)
      try {
        trace('avatar_load_start')
        const avatar = await bounded(AvatarManager.shared.load(id, info => {
          if (signal.aborted || !pending) return
          if (info.type === 'failed') {
            failSession(sdkIssue(info.error, 'resource'))
            return
          }
          const p = info.progress ?? 0
          setLoadProgress(Math.min(100, Math.round(p <= 1 ? p * 100 : p)))
        }), 60000, signal, 'resource')
        if (signal.aborted) return
        pending = false
        if (avatar.id !== id) throw new ConnectionIssue('resource', ' 加载的形象与所选外教不一致。')
        trace('avatar_loaded')
        const view = new AvatarView(avatar, mountDiv, {
          audioFormat: { channelCount: 1, sampleRate: config?.sampleRate ?? 24000 },
        })
        avatarViewRef.current = view
        const current = () => !signal.aborted && avatarViewRef.current === view
        const firstFrame = new Promise<void>(resolve => {
          view.onFirstRendering = () => {
            if (!current()) return
            trace('first_frame')
            setFirstFrameRendered(true)
            setAvatarLoading(false)
            resolve()
          }
        })
        view.controller.onConnectionState = state => {
          if (!current()) return
          const wasConnected = sdkConnected.current
          sdkConnected.current = state === 'connected'
          if (!wasConnected && sdkConnected.current) trace('motion_connected')
          if (state === 'failed' || (state !== 'connected' && wasConnected) ||
              (state === 'disconnected' && connecting.current)) {
            // AvatarKit can emit failed immediately before a more specific
            // onError (e.g. token rejected). Allow that code to take priority.
            setConnectionState(state)
            queueMicrotask(() => {
              if (current() && !sdkConnected.current) failSession(new ConnectionIssue('sdk'))
            })
            return
          }
          setConnectionState(state)
          if (sdkConnected.current) connectedCallback.current?.()
        }
        view.controller.onConversationState = state => {
          if (!current() || !playback.id || (!playback.hasAudio && !receiving.current)) return
          const at = performance.now()
          if (state === 'playing') {
            sdkIdleAt.current = undefined
            updateTiming(playback.id, row => withPlayback(row, at))
          } else if (state === 'idle') sdkIdleAt.current = at
          convStateRef.current = state
          setConversationState(state)
          trace('sdk_state', { state })
          if (state === 'idle') recorderRef.current?.notifyAvatarStoppedSpeaking()
          playbackCompleted(playback.observe(state))
        }
        view.controller.onError = error => {
          if (current()) failSession(sdkIssue(error))
        }
        view.controller.frameRateMonitorEnabled = true
        view.controller.onFrameRateInfo = info => {
          if (current() && Number.isFinite(info.fps)) setFps(Math.round(info.fps))
        }
        await bounded(firstFrame, 15000, signal, 'first_frame')
      } catch (error) {
        if (!signal.aborted) failSession(sdkIssue(error, pending ? 'resource' : 'render'))
      }
    }
    void mountCharacter()
    return () => {
      session.signal.removeEventListener('abort', cancel)
      cancel()
      releaseAvatar()
    }
  }, [sdkReady, selectedChar, config?.sampleRate])

  useEffect(() => () => {
    micEpoch.current++
    micOpening.current?.abort()
    try { speechRecRef.current?.abort() } catch {}
    speechRecRef.current = null
    void recorderRef.current?.close().catch(() => {})
    recorderRef.current = null
    releaseSession()
  }, [playback])

  // A single dispatch path for the button and keyboard also clears manual
  // capture state when no audio is submitted (for example, a short tap).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // Leave Space to the focused control inside modal sheets.
      if (e.target instanceof Element && e.target.closest('dialog[open]')) return
      if (!isSendShortcut(e) || !recorderRef.current?.isCapturing) return
      e.preventDefault()
      sendRecording()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const ensureWebSocket = useCallback(async (): Promise<WebSocket> => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      return wsRef.current
    }

    if (wsRef.current?.readyState === WebSocket.CONNECTING) {
      throw new Error('对话正在连接，请稍候')
    }
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !sdkConnected.current) throw new ConnectionIssue('socket')
    return bounded(new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(resolveWsUrl())
      wsRef.current = ws
      ws.onopen = () => {
        if (wsRef.current !== ws || signal.aborted) {
          ws.close()
          reject(new Error('对话已切换'))
          return
        }
        setWsConnected(true)
        configure(ws)
        resolve(ws)
      }

      ws.onmessage = (ev) => {
        if (wsRef.current !== ws || signal.aborted) return
        let msg: any
        try { msg = JSON.parse(ev.data) } catch { return }
        if (!msg || !playback.accepts(msg.sessionId, msg.turnId)) return
        if (msg.type === 'error' || msg.type === 'noise_ignored') {
          clearTimeout(playbackTimer.current)
          msg.reason = msg.type === 'error' ? failureReason(msg.reason) : undefined
        }
        const waiting = waitingForTranscript.current
        if (waiting && waiting.id === msg.turnId) {
          if (msg.type === 'status') return
          if (msg.type === 'noise_ignored' || msg.type === 'error') {
            waitingForTranscript.current = null
            updateTiming(waiting.id, { outcome: msg.type === 'error' ? 'failed' : 'ignored', reason: msg.reason })
            playback.cancel()
            showToast('上一段识别未完成，已保留新录音')
            waiting.send?.()
            return
          }
        }
        switch (msg.type) {
          case 'noise_ignored':
            updateTiming(msg.turnId, { outcome: 'ignored' })
            playback.cancel()
            setPipelineStage('idle')
            setInterruption(false)
            showToast('没有识别到有效语音，请靠近麦克风再说一次')
            break
          case 'interrupted':
            triggerInterrupt()
            break
          case 'status':
            if (msg.state === 'transcribing' || msg.state === 'thinking' || msg.state === 'speaking') {
              setPipelineStage(msg.state)
              trace('server_stage', { state: msg.state })
            }
            break

          case 'transcript': {
            if (msg.role !== 'assistant' && msg.role !== 'user') return
            const { turnId, role, text } = msg
            if (typeof text !== 'string' || !text.trim()) return
            updateTiming(turnId, row => row.kind !== 'voice' ? row :
              { ...row, ...(role === 'user' ? { transcribed: true } : { answered: true }) })
            const teacher = options.current.teacher?.name
            setTurns(prev => {
              const found = prev.find(t => t.turnId === turnId && t.role === role)
              if (found) return prev.map(t => t === found ? { ...t, text } : t)
              return [...prev, { id: `${turnId}-${role}`, turnId, role, text, teacher, timestamp: formatNow() }]
            })
            if (role === 'user' && waiting && waiting.id === turnId) {
              // The first input is now in server history. Keep the new recording
              // and retire its predecessor before any reply can be played.
              triggerInterrupt(false)
              waiting.send?.()
            }
            break
          }
          case 'metrics':
            updateTiming(msg.turnId, serverFields(msg))
            break

          case 'audio':
          case 'turn_end': {
            const view = avatarViewRef.current
            if (!view) { triggerInterrupt(false, false); return }
            try {
              if (msg.type === 'audio') {
                const pcm = base64ToAlignedPcmBuffer(msg.pcmBase64 || '')
                const first = !playback.hasAudio
                if (!pcm.byteLength) return
                if (first) updateTiming(msg.turnId, { receivedAt: performance.now() })
                sdkIdleAt.current = undefined
                receiving.current = true
                let accepted = false
                try { accepted = playback.append(view.controller, pcm) }
                finally { receiving.current = false }
                if (accepted) {
                  recorderRef.current?.addPlaybackReference(pcm)
                  if (first) {
                    trace('first_pcm_accepted', { bytes: pcm.byteLength })
                    setPipelineStage('speaking')
                  }
                }
              } else {
                trace('pcm_complete')
                // The existing session/turn guard above also protects caption
                // offsets. Keep transcript text and the translation key intact.
                if (Array.isArray(msg.cues) && msg.cues.length) {
                  setTurns(prev => prev.map(t => t.turnId === msg.turnId && t.role === 'assistant'
                    ? { ...t, cues: msg.cues } : t))
                }
                receiving.current = true
                try { playbackCompleted(playback.end(view.controller)) }
                finally { receiving.current = false }
                if (playback.id === msg.turnId) {
                  clearTimeout(playbackTimer.current)
                  playbackTimer.current = window.setTimeout(() => {
                    if (!playback.accepts(msg.sessionId, msg.turnId)) return
                    updateTiming(msg.turnId, { outcome: 'failed', reason: 'playback_timeout' })
                    failSession(new ConnectionIssue('playback'))
                  }, 45000)
                }
              }
            } catch {
              failSession(new ConnectionIssue('playback'))
            }
            break
          }
          case 'error': {
            const { turnId, caption, reason, canReplay, completeCaption } = msg
            updateTiming(turnId, { outcome: 'failed', reason })
            const teacher = options.current.teacher?.name
            setTurns(prev => {
              const found = prev.find(t => t.turnId === turnId && t.role === 'assistant')
              const fields = { failed: true, canReplay: !!canReplay, completeCaption: !!completeCaption }
              if (found) return prev.map(t => t === found ? { ...t, ...fields } : t)
              if (!caption || typeof caption !== 'string') return prev
              return [...prev, { id: turnId + '-assistant', turnId, teacher, role: 'assistant',
                timestamp: formatNow(), text: caption, ...fields }]
            })
            triggerInterrupt(false, false)
            const issue = serviceIssue(reason)
            if (issue.kind === 'token' || issue.kind === 'config') failSession(issue)
            else if (canReplay && caption) {
              countConnectionIssue(issue)
              showToast(issue.message)
            }
            else pauseInput(issue)
            break
          }
        }
      }
      ws.onerror = ws.onclose = () => {
        const error = new ConnectionIssue('socket')
        reject(error)
        if (ws === wsRef.current && !signal.aborted) failSession(error)
      }
    }), 10000, signal, 'socket')
  }, [playback, showToast, triggerInterrupt, setPipelineStage])

  function watchResponse(sessionId: string, turnId: string) {
    clearTimeout(playbackTimer.current)
    // The server normally resolves a turn in its own 30 s budget. Cover
    // silent network loss too, including a missing response or missing end.
    playbackTimer.current = window.setTimeout(() => {
      if (!playback.accepts(sessionId, turnId)) return
      const waiting = waitingForTranscript.current
      updateTiming(turnId, { outcome: 'failed', reason: 'timeout' })
      triggerInterrupt(false, false)
      if (waiting) {
        showToast('上一段识别超时，已保留新录音')
        waiting.send?.()
      } else {
        pauseInput(new ConnectionIssue('timeout'))
      }
    }, 45000)
  }

  function sendTurn(ws: WebSocket, type: 'user_audio' | 'user_text' | 'greet' | 'replay', payload: { sourceTurnId?: string; capped?: boolean; dictation?: boolean; quick?: boolean } & object = {}) {
    if (failed.current || paused.current || !sdkConnected.current || ws !== wsRef.current ||
        ws.readyState !== WebSocket.OPEN) throw new ConnectionIssue('socket')
    if (Date.now() >= expiration.current) {
      failSession(new ConnectionIssue('token'))
      return
    }
    if (playback.id) triggerInterrupt()
    if (failed.current) return
    recorderRef.current?.resetPlaybackReference()
    const turnId = playback.begin(type === 'user_audio' ? captureId.current : undefined)
    captureId.current = undefined
    sdkIdleAt.current = undefined
    const { teacher, scenario } = options.current
    const row: TurnMetrics = {
      turnId, sessionId: playback.sessionId, teacher: teacher?.name || '', scenario: scenario?.id || '',
      kind: type === 'user_audio' ? 'voice' : type === 'greet' ? 'greeting' : type === 'replay' ? 'replay' : payload.dictation ? 'dictation' : 'text',
      quick: type === 'user_text' && payload.quick || undefined,
      outcome: 'pending', submittedAt: performance.now(),
      lastVoiceAt: type === 'user_audio' ? lastVoiceAt.current : undefined, capped: payload.capped,
    }
    lastVoiceAt.current = undefined
    setLog(prev => ({ ...prev, current: [...prev.current, row] }))
    setTurns(prev => prev.map(t => t.canReplay ? { ...t, canReplay: false } : t))
    try {
      watchResponse(playback.sessionId, turnId)
      const { quick: _quick, ...request } = payload
      ws.send(JSON.stringify({ type, sessionId: playback.sessionId, turnId,
        scenarioId: scenario?.id, teacherId: teacher?.id, ...request }))
    } catch (err) {
      clearTimeout(playbackTimer.current)
      updateTiming(turnId, { outcome: 'failed', reason: 'send' })
      playback.cancel()
      throw err
    }
    setInterruption(false)
    setLiveInterimText('')
    setCaptureSecs(0)
    setManualCapturing(false)
    setPipelineStage(type === 'user_audio' ? 'submitted' : 'thinking')
    trace('sent', { type })
  }

  async function submit(type: 'user_audio' | 'user_text' | 'replay', payload: object, micVersion?: number) {
    const sessionId = playback.sessionId
    const valid = () => sessionId === playback.sessionId &&
      (micVersion === undefined || (micVersion === micEpoch.current && !muteIntent.current))
    if (failed.current || paused.current || connecting.current) return
    try {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) throw new ConnectionIssue('socket')
      if (valid()) sendTurn(ws, type, payload)
    } catch {
      if (valid()) failSession(new ConnectionIssue('socket'))
    }
  }

  function submitWavUtterance(wav: ArrayBuffer, version: number, capped = false) {
    if (version !== micEpoch.current || muteIntent.current) return
    setManualCapturing(false)
    setCaptureSecs(0)
    setRemaining(null)
    if (capped) showToast('本段发言已达时长上限，已自动收尾')
    const send = () => void submit('user_audio', { wavBase64: arrayBufferToBase64(wav), capped }, version)
    if (waitingForTranscript.current) {
      waitingForTranscript.current.send = send
      setPipelineStage('submitted')
    } else send()
  }

  function discardRecording() {
    setLog(previous => ({ ...previous, discarded: previous.discarded + 1 }))
    trace('capture_discarded')
    captureId.current = undefined
    lastVoiceAt.current = undefined
    setManualCapturing(false)
    setRemaining(null)
    setCaptureSecs(0)
    setInterruption(false)
    setPipelineStage(waitingForTranscript.current ? 'transcribing' : 'idle')
    waitingForTranscript.current = null
    showToast('未录到足够清楚的语音，请再说一次')
  }

  function sendRecording() {
    const recorder = recorderRef.current
    if (!recorder?.isCapturing || paused.current || muteIntent.current || !activePractice.current) return
    if (options.current.engine === 'gemini_manual') {
      const wav = recorder.finishManualCapture()
      if (wav) submitWavUtterance(wav, micEpoch.current)
      else discardRecording()
    } else if (!recorder.flushCurrentUtterance()) {
      showToast('录音还太短，请继续说')
    }
  }

  function stopAllMicEngines() {
    micEpoch.current++
    micOpening.current?.abort()
    micOpening.current = null
    setOpeningMic(false)
    setRemaining(null)
    lastVoiceAt.current = undefined
    waitingForTranscript.current = null
    captureId.current = undefined
    const rec = speechRecRef.current
    speechRecRef.current = null
    try { rec?.abort() } catch {}
    const recorder = recorderRef.current
    recorderRef.current = null
    const epoch = micEpoch.current
    void recorder?.close().catch(() => {
      if (epoch === micEpoch.current && activePractice.current && !failed.current) showToast('无法关闭音频上下文，请刷新页面')
    })
    setMicOpen(false)
    setMicLevel(0)
    setManualCapturing(false)
    setLiveInterimText('')
    setCaptureSecs(0)
    setInterruption(false)
    if (pipelineStageRef.current === 'listening') setPipelineStage('idle')
  }

  function setMute(value: boolean) {
    muteIntent.current = value
    setMuted(value)
    if (value) stopAllMicEngines()
  }

  function startBrowserWebSpeech(version: number) {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SpeechRec) throw new ConnectionIssue('dictation')
    const rec = new SpeechRec()
    rec.lang = 'en-US'
    rec.continuous = true
    rec.interimResults = true
    let onset = 0
    const valid = () => !muteIntent.current && micEpoch.current === version && speechRecRef.current === rec
    let started = false
    const ready = new Promise<void>(resolve => {
      // SpeechRecognition.start() returns before a permission decision.
      rec.onstart = () => {
        if (!valid()) return
        started = true
        resolve()
      }
    })
    rec.onresult = (event: any) => {
      if (!valid()) return
      let interim = ''
      let finalChunk = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const item = event.results[i]
        if (item.isFinal) finalChunk += item[0].transcript
        else interim += item[0].transcript
      }
      if ((interim.trim().split(/\s+/).length >= 2 || finalChunk.trim()) && playback.id) {
        triggerInterrupt(true)
      }
      if (interim.trim()) {
        if (!onset) onset = performance.now()
        setLiveInterimText(interim.trim())
        if (!playback.id) setPipelineStage('listening')
      }
      if (finalChunk.trim()) {
        // Browser dictation provides no ASR-only timing.
        const elapsed = onset ? Math.round(performance.now() - onset) : undefined
        trace('dictation_final', elapsed ? { interimToFinalMs: elapsed } : {})
        onset = 0
        void submit('user_text', { text: finalChunk.trim(), dictation: true }, version)
      }
    }
    rec.onerror = (ev: any) => {
      if (!valid() || ev.error === 'no-speech') return
      if (ev.error === 'network') journey.event('network_error')
      if (ev.error === 'network' && started && !connecting.current) {
        stopAllMicEngines()
        showToast('浏览器听写网络异常，已切换到自由开口模式')
        handleSwitchAsrEngine('gemini_vad')
      } else pauseInput(new ConnectionIssue(ev.error === 'network' ? 'dictation' : 'mic'))
    }
    rec.onend = () => {
      if (!valid()) return
      if (!started || micOpening.current) return pauseInput(new ConnectionIssue('dictation'))
      // Continuous recognition still ends periodically in Chromium. Re-arm
      // with the same deadline and stale-result guard as the initial start.
      speechRecRef.current = null
      setMicOpen(false)
      setLiveInterimText('')
      if (pipelineStageRef.current === 'listening') setPipelineStage('idle')
      void activateSelectedMic('web_speech')
    }
    speechRecRef.current = rec
    rec.start()
    return ready
  }

  async function activateSelectedMic(engine: Engine) {
    if (muteIntent.current || micOpening.current || failed.current || paused.current || !sdkConnected.current) return false
    const opening = new AbortController()
    micOpening.current = opening
    setOpeningMic(true)
    const version = ++micEpoch.current
    const valid = () => version === micEpoch.current && !muteIntent.current
    try {
      if (engine === 'web_speech') {
        await bounded(startBrowserWebSpeech(version), 30000, opening.signal, 'mic')
        if (!valid()) return false
        setMicOpen(true)
        return true
      }
      const recorder = new SmartVoiceRecorder({
        mode: engine === 'gemini_manual' ? 'manual' : 'auto_vad',
        isAvatarSpeaking: () => playback.hasAudio || convStateRef.current !== 'idle'
          || pipelineStageRef.current === 'speaking',
        getScenarioId: () => options.current.scenario?.id,
        shouldPauseAutoVad: () => !!waitingForTranscript.current?.send,
        onLimitWarning: seconds => { if (valid()) setRemaining(seconds) },
        onLastVoice: at => { if (valid()) lastVoiceAt.current = at },
        onLevel: rms => { if (valid()) setMicLevel(Math.min(1, rms * 11)) },
        onBargeIn: () => { if (valid()) triggerInterrupt(true) },
        onSpeechStart: () => {
          if (!valid()) return
          const state = pipelineStageRef.current
          if (playback.id) {
            if (state === 'submitted' || state === 'transcribing') {
              waitingForTranscript.current = { id: playback.id }
            } else triggerInterrupt(false)
          }
          setRemaining(null)
          lastVoiceAt.current = undefined
          captureId.current = crypto.randomUUID()
          setCaptureSecs(0)
          setPipelineStage('listening')
          trace('capture_started')
        },
        onSpeechProgress: sec => { if (valid()) setCaptureSecs(sec) },
        onSpeechDiscarded: () => {
          if (valid()) discardRecording()
        },
        onUtteranceComplete: (wav, reason) => submitWavUtterance(wav, version, reason === 'limit'),
        onDiagnostic: diagnostics ? sample => trace(String(sample.event), sample) : undefined,
      })
      recorderRef.current = recorder
      await bounded(recorder.open(), 30000, opening.signal, 'mic')
      if (!valid()) return false
      setMicOpen(true)
      return true
    } catch (error) {
      if (valid()) pauseInput(error instanceof ConnectionIssue ? error : new ConnectionIssue('mic'))
      return false
    } finally {
      if (micOpening.current === opening) {
        micOpening.current = null
        setOpeningMic(false)
      }
    }
  }

  function handleSwitchAsrEngine(next: Engine) {
    if (next === options.current.engine || failed.current || connecting.current) return
    if (paused.current) journey.resume(performance.now())
    paused.current = false
    setNotice(null)
    stopAllMicEngines()
    setAsrEngine(next)
    options.current.engine = next
    if (avatarViewRef.current && wsRef.current?.readyState === WebSocket.OPEN &&
        sdkConnected.current &&
        next !== 'gemini_manual' && !muteIntent.current) void activateSelectedMic(next)
  }

  useEffect(() => {
    if (!reviewReady || !firstFrameRendered || !autoStart.current || !activePractice.current) return
    autoStart.current = false
    void connectAvatar(true)
  }, [reviewReady, firstFrameRendered])

  function handleStartSession() {
    return connectAvatar(false)
  }

  async function connectAvatar(automatic: boolean) {
    const view = avatarViewRef.current
    const signal = lifetime.current?.signal
    if (!activePractice.current || !view || !signal || signal.aborted || connecting.current || !firstFrameRendered ||
        (sdkConnected.current && wsRef.current?.readyState === WebSocket.OPEN)) return
    if (Date.now() >= expiration.current) return failSession(new ConnectionIssue('token'))
    const sessionId = playback.sessionId
    const active = () => !signal.aborted && view === avatarViewRef.current && sessionId === playback.sessionId
    autoStart.current = false
    connecting.current = true
    setNeedsGesture(false)
    setStarting(true)
    try {
      // The initial click can lose transient browser activation while the
      // avatar downloads. Ask for a second gesture only if audio is blocked.
      try {
        await bounded(view.controller.initializeAudioContext(), automatic ? 3000 : 15000, signal, 'playback')
      } catch (error) {
        if (!active()) return
        if (automatic && (sdkIssue(error).kind === 'playback' ||
            (error as { name?: string } | null)?.name === 'NotAllowedError')) {
          setNeedsGesture(true)
          return
        }
        throw error
      }
      if (!active()) return
      const start = async () => {
        if (!sdkConnected.current) await view.controller.start()
        if (active() && !sdkConnected.current) await new Promise<void>(resolve => { connectedCallback.current = resolve })
      }
      await bounded(start(), 15000, signal, 'sdk')
      if (!active()) return
      const ws = await ensureWebSocket()
      if (!active()) return
      trace('coach_connected')
      journey.connection(performance.now())
      const engine = options.current.engine
      if (!muteIntent.current && engine !== 'gemini_manual') {
        stopAllMicEngines()
        if (!await activateSelectedMic(engine)) return
      }
      if (active() && !paused.current && !playback.id && pipelineStageRef.current !== 'listening') {
        sendTurn(ws, 'greet')
      }
    } catch (error) {
      if (active()) failSession(sdkIssue(error, sdkConnected.current ? 'socket' : 'sdk'))
    } finally {
      if (active()) {
        connectedCallback.current = null
        connecting.current = false
        setStarting(false)
      }
    }
  }

  function resetDialogue() {
    triggerInterrupt()
    paused.current = false
    setNotice(null)
    stopAllMicEngines()
    playback.reset()
    clearPractice('scenario')
    setPipelineStage('idle')
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) configure(ws)
  }

  async function restartDialogue(next?: ScenarioInfo) {
    if (failed.current || connecting.current) return
    if (next && next.id === options.current.scenario?.id) {
      showToast('已在当前场景，保留练习记录')
      return
    }
    if (next) {
      options.current.scenario = next
      setSelectedScenario(next)
    }
    if (!activePractice.current) return
    const wasListening = micOpen || (!!recorderRef.current && !muteIntent.current)
    resetDialogue()
    const sessionId = playback.sessionId
    if (connectionState !== 'connected') return
    if (wsRef.current?.readyState===WebSocket.OPEN) journey.connection(performance.now())
    if (wasListening && asrEngine !== 'gemini_manual' && !muteIntent.current) {
      if (!await activateSelectedMic(asrEngine)) return
    }
    const ws = wsRef.current
    if (next && ws?.readyState === WebSocket.OPEN && sessionId === playback.sessionId &&
        !playback.id && pipelineStageRef.current !== 'listening') {
      try { sendTurn(ws, 'greet') } catch { failSession(new ConnectionIssue('socket')) }
    }
  }

  function selectTeacher(teacher: CharacterInfo) {
    if (teacher.id === options.current.teacher?.id || failed.current || connecting.current) return
    options.current.teacher = teacher
    setSelectedChar(teacher)
    if (!activePractice.current) return
    autoStart.current = false
    journey.pause(performance.now())
    setNeedsGesture(true)
    triggerInterrupt()
    paused.current = false
    setNotice(null)
    releaseAvatar()
    setConnectionState('disconnected' as ConnectionState)
    setFirstFrameRendered(false)
    setAvatarLoading(true)
    stopAllMicEngines()
    playback.reset()
    setPipelineStage('idle')
    setTypedInput('')
    setTurns(prev => prev.map(t => t.canReplay ? { ...t, canReplay: false } : t))
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) configure(ws)
  }

  async function startManual() {
    if (muteIntent.current || !sdkConnected.current || recorderRef.current?.isCapturing) return
    if (waitingForTranscript.current?.send) return
    if (recorderRef.current && !micOpen) return
    if (!recorderRef.current && !(await activateSelectedMic('gemini_manual'))) return
    if (!recorderRef.current || muteIntent.current || options.current.engine !== 'gemini_manual') return
    recorderRef.current.startManualCapture()
    setManualCapturing(!!recorderRef.current?.isCapturing)
  }

  async function handleMicButtonClick() {
    if (micOpening.current || connecting.current || paused.current || failed.current) return
    if (asrEngine !== 'gemini_manual') {
      if (micOpen) setMute(true)
      else {
        setMute(false)
        stopAllMicEngines()
        await activateSelectedMic(asrEngine)
      }
      return
    }
    if (muteIntent.current) setMute(false)
    if (recorderRef.current?.isCapturing) sendRecording()
    else await startManual()
  }

  function interruptButton() {
    triggerInterrupt(true)
    if (muteIntent.current) return
    if (asrEngine === 'gemini_vad') recorderRef.current?.expectFollowUp(2000)
    if (asrEngine === 'gemini_manual') void startManual()
    else if (!micOpen) {
      stopAllMicEngines()
      void activateSelectedMic(asrEngine)
    }
  }

  function handleSendText(rawText: string, quick = false) {
    const text = rawText.trim()
    if (!text) return
    if (connectionState !== 'connected' || !wsConnected || paused.current || connecting.current) {
      showToast(paused.current ? '请先恢复练习' : '请先连接数字人')
      return
    }
    if (pipelineStageRef.current === 'listening' || waitingForTranscript.current) {
      showToast('请先发送或停止当前语音')
      return
    }
    if (!quick) setTypedInput('')
    void submit('user_text', { text, quick })
  }

  function showReview() {
    if (!reviewDialog.current || reading || stats.voice < 3 || openingMic || micOpening.current ||
        pipelineStageRef.current !== 'idle' || playback.id || !activePractice.current || paused.current || failed.current) return
    reopenMic.current = micOpen && !muteIntent.current && asrEngine !== 'gemini_manual'
    stopAllMicEngines()
    journey.pause(performance.now())
    journey.event('summary')
    setReading(true)
    reviewDialog.current.showModal()
  }
  function continuePractice(reopen = true) {
    reviewDialog.current?.close()
    setReading(false)
    if (failed.current || !activePractice.current) return
    journey.resume(performance.now())
    const engine = options.current.engine
    if (reopen && reopenMic.current && !muteIntent.current && engine !== 'gemini_manual') {
      void activateSelectedMic(engine)
    }
    reopenMic.current = false
  }
  function recordOffer() {
    journey.offer()
    redrawMetrics(v=>v+1)
  }
  function recordSubmission() {
    journey.rehearse()
    redrawMetrics(v=>v+1)
  }

  const offline = import.meta.env.VITE_OFFLINE_REVIEW === 'true'
  const [step, setStep] = useState(0)
  const [demoCut, setDemoCut] = useState(false)
  const [demoEnd, setDemoEnd] = useState<number | null>(null)
  function jump(next: number) {
    if (next <= 6) setDemoCut(false)
    if (next !== lastStep) setDemoEnd(null)
    setStep(next)
  }
  const historyButton=useRef<HTMLButtonElement>(null)
  const hints=useRef<HTMLDialogElement>(null)
  const input=useRef<HTMLInputElement>(null)
  const [open,setOpen]=useState(false)
  const [unread,setUnread]=useState(false)
  const [bilingual,setBilingual]=useState(false)
  const [historyId,setHistoryId]=useState(0)
  const translations=useMemo(()=>new PracticeTranslations(),[historyId])
  useEffect(()=>()=>translations.cancel(),[translations])
  function resetDisplay(){
    translations.cancel()
    setOpen(false)
    setUnread(false)
    setBilingual(false)
    setHistoryId(id=>id+1)
  }
  const closeHistory=useCallback(()=>{
    setOpen(false)
    requestAnimationFrame(()=> (historyButton.current ?? document.querySelector<HTMLButtonElement>('.showlog'))?.focus({preventScroll:true}))
  },[])
  const openHistory=(target:'input'|'latest'|'history'='history')=>{
    setOpen(true)
    requestAnimationFrame(()=>{
      const panel=document.getElementById('logpane')
      if(target==='input' && input.current) input.current.focus({preventScroll:true})
      else panel?.querySelector<HTMLButtonElement>('.closeLog')?.focus({preventScroll:true})
      if(target==='latest'){
        const list=panel?.querySelector('.chat-messages')
        if(list) list.scrollTop=list.scrollHeight
      }
    })
  }
  useEffect(()=>{
    if(!open)return
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!e.isComposing&&!document.querySelector('dialog[open]'))closeHistory()
    }
    window.addEventListener('keydown',escape)
    return ()=>window.removeEventListener('keydown',escape)
  },[open,closeHistory])
  const privacy = useRef<HTMLDialogElement>(null)
  const example = offline && step > 0
  const done = ended || step === lastStep || writing
  const home = !reviewReady && !example && !done
  const active = !home && !done
  const start = () => {
    setWriting(false)
    resetDisplay()
    if (offline) jump(1)
    else startPractice()
    if (window.innerWidth < 980) window.scrollTo({ top: 0 })
  }
  const finish = () => {
    translations.cancel()
    setOpen(false)
    if (offline) {
      setDemoEnd(step)
      if (step === 6) setDemoCut(true)
      jump(lastStep)
    } else endPractice()
    if (window.innerWidth < 980) window.scrollTo({ top: 0 })
  }
  const error = step === 9 ? new ConnectionIssue('network') : bootError
  const problem = error && <div className="boot-card error" data-error={error.kind} role="alert">
    <h2>{error.kind === 'quota' ? 'Spatius 额度不足' : '连接遇到问题，请重试'}</h2>
    <p>{error.message}</p>
    <p>{error.kind === 'quota' ? '额度恢复后再点“重新连接”。页面不会自动重试。'
      : active ? '重新连接会开始新对话，不会重发录音。' : '修复后可重新读取本地配置。'}</p>
    <button className="primary-btn retry-btn" onClick={example ? start : ()=>{resetDisplay();reconnect()}}>{active ? '重新连接' : '重新加载'}</button>
    {['sdk','sdk_init','sdk_init_timeout'].includes(error.kind) && <button className="ghost-btn" onClick={()=>window.location.reload()}>刷新页面</button>}
  </div>
  if (!config || !selectedChar || !selectedScenario) {
    return <main className="boot-screen">{problem || <div className="boot-card" role="status">
      <span className="spinner"/>正在读取练习设置…
    </div>}{reviewReady && <button className="end-session-btn" onClick={finish}>结束练习</button>}</main>
  }

  const preview = example ? previewExample(demoEnd ?? step,selectedScenario,selectedChar,demoCut,asrEngine==='web_speech') : undefined
  const progress = preview?.stats ?? (home ? practiceStats(newPractice()) : stats)
  const messages = preview?.turns ?? (home ? [] : turns)
  const live = connectionState === 'connected' && wsConnected
  const connected = example ? step>=2 && step<=8 : live
  const loading = active && !error && (example ? step === 1 : avatarLoading || !firstFrameRendered || homeLoading)
  const busy = loading || starting || !!error || needsGesture
  const stage: Stage = example ? (step===3?'listening':step===4?'transcribing':step===5?'thinking':step===6?'speaking':'idle') : pipelineStage
  const mic = example ? connected && step!==8 && (asrEngine!=='gemini_manual' || step>=3) : micOpen
  const silent = example ? step===8 : muted
  const manual = asrEngine==='gemini_manual'
  const dictation = asrEngine==='web_speech'
  const recording = stage==='listening' && !dictation && (!manual || manualCapturing || example)
  const playing = example ? step===6 : conversationState==='playing'
  const canInterrupt = stage==='speaking' || (!example && conversationState!=='idle')
  const cut = example ? demoCut && step===7 : interruption
  const canSendText = live && !busy && !notice && stage!=='listening' && !waitingForTranscript.current
  const byTurn = new Map(practiceRows.map(row => [row.turnId,row]))
  const latest = practiceRows.at(-1)
  const task = goals[selectedScenario.id] ?? goals.interview
  const name = selectedChar.name
  const micLabel = silent ? '麦克风已关闭' : manual ? recording ? '正在录音' : mic ? '麦克风就绪，尚未录音' : '点击开始说话'
    : mic ? dictation ? '浏览器听写中' : '麦克风已开启' : '点击开启麦克风'
  const status = error ? '练习未连接' : notice ? '练习已暂停' : done ? '练习已结束' : home ? '外教预览' :
    loading ? '正在加载外教…' : openingMic ? '正在请求麦克风权限…' : needsGesture ? '外教已就绪，点击继续' :
    starting || !connected ? '正在连接外教…' :
    stage==='listening' ? (cut ? '已打断 · ' : '') + (dictation ? liveInterimText ? `正在听写 “${liveInterimText}”` : '正在听写…'
      : manual ? '正在录音，再次点击发送' : '我在听，请继续说') :
    stage==='submitted' ? waitingForTranscript.current?.send ? '已录好补充，等待上一段识别…' : '录音已发送，等待接收…' :
    stage==='transcribing' ? '正在理解你的回答…' :
    stage==='thinking' ? `${name} 正在思考…` :
    stage==='speaking' ? !playing ? `${name} 正在准备语音…` : mic && !manual && !silent ? '正在回答，可以随时开口打断' : `${name} 正在回答` :
    silent ? micLabel : cut ? '已打断 · ' + (mic && !manual ? '请直接开口' : micLabel) :
    mic && !manual && !dictation ? '麦克风就绪，请直接开口' : micLabel
  const showStill = offline || !firstFrameRendered || !!error || !active
  const canChange = !done && !example && !starting && !loading && !error
  const reviewProps = { scene:selectedScenario, teacher:selectedChar, words:evidence, voice:stats.voice,
    duration:journey.duration(performance.now()), offline, submitted:recordSubmission, offered:recordOffer }
  const showHistory=open && !home && !writing
  const canReplay=live && !notice && stage==='idle' && !playback.id
  const readyForReview=!busy && canReplay && !openingMic
  const toggleBilingual=()=>setBilingual(v=>!v)
  const tip=bilingual?'关闭中文翻译':'显示中文翻译'
  const hintsButton=<button type="button" className="ib helpbtn hints-toggle toolbtn tip" aria-haspopup="dialog"
    aria-label="回答灵感" title="回答灵感" onClick={()=>hints.current?.showModal()}><Icon name="light" size={20}/></button>
  const entry=<form className="text-fallback-bar entrybar" onSubmit={e=>{
    e.preventDefault()
    if(canSendText&&!example)handleSendText(typedInput)
  }}>
    {hintsButton}
    <input ref={input} aria-label="输入英语回答" autoComplete="off" placeholder={example?'离线示例，不发送文字':'输入英文…'}
      disabled={example} value={typedInput} onChange={e=>setTypedInput(e.target.value)}/>
    <button type="submit" className="ib doSend" aria-label="发送" disabled={!typedInput.trim() || !canSendText}>
      <Icon name="up" size={20}/>
    </button>
  </form>
  const settings = {
    home, scene:selectedScenario, teacher:selectedChar, teachers:config.characters, scenes:config.scenarios,
    engine:asrEngine, canChange, canChangeMode:!error&&!loading&&!starting&&!example&&!done,
    selectTeacher:(ch:CharacterInfo)=>{
      if(ch.id!==selectedChar.id){translations.cancel();setOpen(false)}
      selectTeacher(ch)
    },
    selectScene:(sc:ScenarioInfo)=>{if(sc.id!==selectedScenario.id)resetDisplay();void restartDialogue(sc)},
    selectMode:handleSwitchAsrEngine,
  }
  const header=<header className={active?'caphead topbar':'topbar'}>
    <div className="logo brand"><img src="/wave.svg" alt="" width="32" height="32"/><b>SpeakFlow <em>AI</em></b></div>
    {active&&<PracticeSettings {...settings}/>}
    {offline && <span className="offline-label">离线预览</span>}
    {!home&&!writing&&<Progress stats={progress} done={done} example={example}/>}
    <TimingPanel rows={rows} latest={latest} fps={fps} analytics={journey.snapshot(practiceRows)}
      connected={connectionState==='connected'} offline={offline}/>
  </header>

  // The square SDK host and preview use the same frame. Its DOM identity never
  // depends on history visibility, message arrival, language or speaking state.
  const portrait=<div className="studio">
    <div className="light"/>
    <div className={`personImg pic${['Clara','Halima','Kian','Julian'].indexOf(name)}`}>
      {showStill && <div className="still"><Portrait person={selectedChar} stage/></div>}
      <div ref={stageHostRef} className={`avatar-stage-host${showStill?' covered':''}`}/>
    </div>
    <div className="shade"/>
  </div>
  const launch=<div className="startArea">
    {problem||<>
      <button className="primary-btn start-session-btn main start" onClick={start}>
        <Icon size={21} name={offline?'play':'mic'}/>{offline?'预览陪练流程':'开始英语陪练'}
      </button>
      <div className="privacy"><Icon name="shield" size={15}/>
        {offline ? <>不使用麦克风或服务额度<button className="summary-trial" onClick={()=>{resetDisplay();setWriting(true)}}>试用练习总结</button></> :
          <>{manual?'首次录音时申请麦克风权限':'开始后将申请麦克风权限'}<button className="privacy-toggle" onClick={()=>privacy.current?.showModal()}>数据说明</button></>}
      </div>
    </>}
  </div>

  const last=messages.at(-1)
  // Never show an older teacher's answer while a different turn is pending.
  const sameTurn=example || (!!last && last.turnId===latest?.turnId && latest?.sessionId===playback.sessionId)
  const caption=active && connected && !notice && sameTurn &&
    (stage==='idle' || stage==='speaking' || stage==='thinking' || (stage==='listening' && cut && last?.interrupted))
    ? last : undefined
  const unavailable=busy || !!notice || !connected
  const summary=!example && progress.voice>=3
  const badge=playing && stage==='speaking'&&!unavailable ? name+' 正在回答'
    : recording ? (cut?'已打断 · 正在收音':'正在收音')
    : stage==='idle'&&summary&&readyForReview&&!silent&&!cut?'三轮目标已达成':status
  const helper=recording?'正在录音 · 也可按空格立即发送'
    : !mic||silent?micLabel
    : canInterrupt?(manual?'可手动打断外教':'直接开口，随时打断')
    : manual?'点击录音，再次点击或按空格发送'
    : dictation?'听写按文字输入统计'
    : stage==='idle'?'直接开口，停顿后自动发送':micLabel
  const mainAction=canInterrupt || recording || summary&&readyForReview
  const micText=openingMic?'正在开启…':manual ? recording?'说完了，立即发送':'点击开始说话':mic?'静音':'开启麦克风'
  const recovery=problem || (notice ? <div className="connection-notice" data-error={notice.kind} role="alert">
    <p>{notice.message}</p>
    <button className="primary-btn retry-btn" disabled={openingMic} onClick={()=>void resumeInput()}>{notice.kind==='mic'?'重试麦克风':'恢复练习'}</button>
  </div> : needsGesture && !loading && !starting ?
    <button className="primary-btn start-session-btn" onClick={()=>void handleStartSession()}><Icon name="play"/>继续连接外教</button>
    : loading || starting || !connected ? <div className="connecting">
      <span className="spinner"/>{openingMic?'等待麦克风授权…':loading&&loadProgress>0?`正在加载 ${name} · ${loadProgress}%`:status}
    </div> : null)
  const endButton=<button className="end-session-btn hang" aria-label="结束练习" title="结束练习" onClick={finish}>
    <Icon name="phone" size={22}/><span className="visually-hidden">结束练习</span>
  </button>
  const controls=<div className="stage-controls-bar controlcenter">
    {recovery ? <div className="recovery">{recovery}{endButton}</div> :
      <div className="ctl">
        <div className="active-mic-controls actionline">
          {manual&&mic&&<button className="mute-btn micon" title="关闭麦克风" aria-label="关闭麦克风" onClick={example?()=>jump(8):()=>setMute(true)}><Icon name="mute" size={21}/></button>}
          <button className={`mic-trigger-btn${mic?' live':''}${manual&&recording?' send-recording-btn':''}${!manual&&mic?' mute-btn':''}${!mic||manual?' primary-btn main':''}${!manual?' micon':''}${silent?' muted':''}`}
            aria-label={micText} title={micText} disabled={openingMic}
            onClick={example?()=>jump(manual?recording?4:3:mic?8:2):()=>void handleMicButtonClick()}>
            <Icon name={manual&&recording?'send':!manual&&silent?'mute':'mic'} size={21}/>
            <span className={mainAction&&!manual?'visually-hidden':''}>{micText}</span>
          </button>
          {canInterrupt&&<button className="plain interrupt interrupt-btn" onClick={example?()=>{setDemoCut(true);jump(7)}:interruptButton}><Icon name="pause"/>立即打断</button>}
          {recording&&!manual&&<button className="primary-btn main send-recording-btn" onClick={example?()=>jump(4):()=>sendRecording()}><Icon name="send"/>说完了，立即发送</button>}
          {summary&&<button className="view-review-btn plain summarybtn" disabled={!readyForReview} onClick={showReview}>
            <Icon name="chart"/>{readyForReview?'查看练习总结':'本轮结束后可看总结'}
          </button>}
          {endButton}
        </div>
        <div className="helper">{helper}</div>
      </div>}
  </div>
  const practice=<main className="workspace room" aria-label="外教练习区">
    <section className="stage-card" aria-label={name}>{portrait}</section>
    {header}
    <div className="lower">
      <div className="cue">
        <div className={`live-state-badge speakerState ${stage}${recording?' recording':''}${connected&&!notice&&!silent?' ready':''}`}
          role="status" aria-label={status}>
          {playing&&stage==='speaking'&&(!mic||dictation||example)&&<Icon name="wave"/>}
          {connected&&mic&&!dictation&&!example&&<div className="meter" role="meter" aria-label="实时麦克风音量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(micLevel*100)}>
            {[.25,.5,.7,1,.6,.85,.4,.3].map((h,i)=><i key={i} style={{height:3+h*21*Math.min(1,micLevel*3)}}/>)}
          </div>}
          <span className="state-text">{badge}</span>
          {recording&&<b>{example?'2.4':captureSecs.toFixed(1)} 秒</b>}
          {recording&&remaining!=null&&<b>还可说 {remaining} 秒</b>}
        </div>
        <Captions turn={caption} audioTime={captionTime} playing={playing} completed={latest?.outcome==='completed'}
          store={translations} session={latest?.sessionId??''} historyOpen={showHistory} bilingual={bilingual} showFull={()=>openHistory('latest')}/>
      </div>
      {controls}
    </div>
    <div className="docks">
      <div className="dockstart">
        <button className="histCtl toolbtn" aria-controls="logpane" aria-expanded={showHistory} ref={historyButton}
          onClick={()=>showHistory?closeHistory():openHistory()}>
          <Icon name={showHistory?'panel':'chat'}/>{showHistory?'收起记录':'对话记录'}{unread&&!showHistory&&<em aria-label="有新消息"/>}
        </button>
      </div>
      <div className="dockend">
        {!showHistory&&hintsButton}
        <button className={`langbtn toolbtn${bilingual?' lit':''}`} role="switch" aria-checked={bilingual}
          aria-label={tip} data-tip={tip} onClick={toggleBilingual}><Icon name="lang" size={20}/>双语</button>
        {!showHistory&&<button className="ib toolbtn typein" title="文字输入" aria-label="文字输入" onClick={()=>openHistory('input')}><Icon name="keyboard" size={20}/></button>}
      </div>
    </div>
  </main>

  return <div className={`coach-shell${home?' home':done?' finished':' call'}${example?' illustrative':''}${showHistory?' open history-open':''}${bilingual?' bilingual':''}`}>
    {home ? <main className="homeB workspace">
      <section className="bigpre stage-card" aria-label="外教预览">
        {portrait}
        <div className="identity">
          <div className="over"><Icon name="eye" size={16}/>外教预览</div>
          <h2>{name}</h2><p>{profile(selectedScenario,selectedChar)}</p>
        </div>
      </section>
      {header}<PracticeSettings {...settings}>{launch}</PracticeSettings>
    </main> : done ? <>
      {header}
      <FinishedReview {...reviewProps} restart={start} home={()=>{
        resetDisplay(); setWriting(false); jump(0); goHome(); window.scrollTo({top:0})
      }} onHistory={writing?undefined:()=>openHistory()}/>
    </> : practice}
    {!home&&!writing&&<History key={historyId} open={showHistory} done={done} messages={messages} teacher={name}
      characters={config.characters} byTurn={byTurn} playing={playing} canReplay={canReplay}
      onReplay={id=>void submit('replay',{sourceTurnId:id})} onClose={closeHistory} bilingual={bilingual}
      toggleBilingual={toggleBilingual} store={translations} footer={done?null:entry} onUnread={setUnread}/>}
    {example&&active&&<Walkthrough step={step} jump={n=>{
      if(n===0)resetDisplay()
      if(n===lastStep)finish()
      else jump(n)
    }} cut={demoCut}/>}
    <dialog ref={hints} className="quick-prompts" aria-label="回答灵感">
      <div className="sheetHead"><h2>回答灵感</h2>
        <button className="ib" aria-label="关闭" onClick={()=>hints.current?.close()}><Icon name="close"/></button></div>
      <div className="qp-list">
        <p>{task.steps[Math.min(progress.voice,2)]}</p>
        {selectedScenario.quickPrompts.map(qp=>example ? <div key={qp} lang="en" className="reference">{qp}</div> :
          <button lang="en" key={qp} className="qp-chip" title="发送这条快捷句" disabled={!canSendText}
            onClick={()=>{hints.current?.close();handleSendText(qp,true)}}>{qp}<Icon name="send" size={15}/></button>)}
        <small>{example?'仅供离线参考':canSendText?'点击发送快捷句，不计入有效语音轮次。':'连接后，请在本轮录音结束时发送。'}</small>
      </div>
    </dialog>
    <dialog className="review-dialog" aria-label="阶段小结" ref={reviewDialog}
      onCancel={e=>{e.preventDefault();continuePractice(false)}}>
      {reading && <>
        <ReviewBody {...reviewProps} live onDismiss={()=>continuePractice(false)}/>
        <div className="review-actions">
          <button className="ghost-btn finish-review-btn" onClick={finish}>结束练习</button>
          <button className="primary-btn continue-btn" onClick={()=>continuePractice()}>继续练习</button>
        </div>
      </>}
    </dialog>

    <dialog ref={privacy} className="privacy-dialog" aria-label="数据说明">
      <div className="timing-info"><h3>数据说明</h3><button className="ghost-btn" onClick={()=>privacy.current?.close()}>关闭</button></div>
      <p>真实练习会使用 Spatius 数字人和模型额度。陪练优先使用百炼。启用备用服务时，录音可能发往 Gemini，对话可能发往 DeepSeek 或 Gemini，合成文本可能发往 Google 或 Gemini。浏览器听写由浏览器提供。</p>
      <p>双语默认关闭。开启后会将当前和可见的外教英文发给百炼翻译。单条翻译只发送所选内容。翻译可能消耗模型额度，译文仅在本次练习内保留。</p>
      <p>请确认额度充足，练习时避免提及敏感信息。</p>
    </dialog>
    {toastMsg && <div className="toast-banner" role="status">{toastMsg}</div>}
  </div>
}
