// A business turn stays current until BOTH the transport and SDK have finished.
// Detach it before calling interrupt(): AvatarKit can synchronously notify idle.
type AudioSink = { send(pcm: ArrayBuffer, end?: boolean): string | null }
type Turn = {
  id: string
  sdkId: string | null
  sending: boolean
  closed: boolean
  started: boolean
  stopped: boolean
}

export class PlaybackTurn {
  sessionId = crypto.randomUUID()
  private active: Turn | null = null
  private cancelled = new Set<string>()

  get id() { return this.active?.id ?? null }
  get hasAudio() { return !!this.active?.sdkId }
  get isClosed() { return !!this.active?.closed }

  reset() {
    this.sessionId = crypto.randomUUID()
    this.active = null
    this.cancelled.clear()
  }

  begin(id: string = crypto.randomUUID()) {
    if (this.active) throw new Error('上一轮尚未结束')
    if (!id || this.cancelled.has(id)) throw new Error('无效的轮次标识')
    this.active = { id, sdkId: null, sending: false, closed: false, started: false, stopped: false }
    return id
  }

  accepts(sessionId: string, id: string) {
    return !!id && sessionId === this.sessionId && id === this.id && !this.cancelled.has(id)
  }

  cancel() {
    const id = this.id
    if (id) this.cancelled.add(id)
    this.active = null
    return id
  }

  append(sink: AudioSink, pcm: ArrayBuffer) {
    const turn = this.active
    if (!turn || turn.closed || turn.sending || !pcm.byteLength || pcm.byteLength % 2) return false
    if (turn.stopped) {
      turn.started = false
      turn.stopped = false
    }
    turn.sending = true
    try {
      const sdkId = sink.send(pcm, false)
      if (!sdkId || (turn.sdkId && sdkId !== turn.sdkId)) throw new Error('数字人未接收本轮音频')
      turn.sdkId = sdkId
      return this.active === turn
    } finally {
      turn.sending = false
    }
  }

  end(sink: AudioSink) {
    const turn = this.active
    if (!turn || turn.closed || turn.sending) return
    if (!turn.sdkId) throw new Error('本轮没有可播放的语音')
    turn.sending = true
    try {
      if (sink.send(new ArrayBuffer(0), true) !== turn.sdkId) throw new Error('数字人音频收尾失败')
      turn.closed = true
    } finally {
      turn.sending = false
    }
    return this.complete()
  }

  observe(state: 'playing' | 'idle' | 'paused') {
    const turn = this.active
    if (!turn || (!turn.sdkId && !turn.sending)) return
    if (state === 'playing') {
      turn.started = true
      turn.stopped = false
    }
    if (state === 'idle' && turn.started) turn.stopped = true
    return this.complete()
  }

  private complete() {
    const turn = this.active
    if (!turn?.closed || !turn.sdkId || !turn.stopped) return
    this.active = null
    return turn.id
  }
}
