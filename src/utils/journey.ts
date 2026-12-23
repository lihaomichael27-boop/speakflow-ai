import type { TurnMetrics, ChatTurn } from '../types'
import type { Evidence } from './learning'
import { validVoice } from './practice.ts'

// A user's own input remains identifiable even if the coach failed or was
// interrupted. Never infer speech from an assistant quote or a shortcut.
export function ownWords(turns: ChatTurn[], rows: TurnMetrics[]): Evidence[] {
  const submitted = new Map(rows.map(row => [row.turnId, row]))
  const result: Evidence[] = []
  for (const { role, turnId, text } of turns) {
    const row = submitted.get(turnId)
    if (role !== 'user' || !text.trim() || !row || row.quick || row.outcome === 'ignored') continue
    if (row.kind === 'voice' && !row.transcribed) continue
    if (row.kind === 'voice' || row.kind === 'text' || row.kind === 'dictation') {
      result.push({ id: turnId, source: row.kind, text })
    }
  }
  return result
}

function voiceCounts(rows: TurnMetrics[]) {
  const voice = rows.filter(row => row.kind === 'voice')
  const first = voice.find(row => row.transcribed && row.outcome !== 'ignored')
  const successes = voice.filter(validVoice)
  const latencies = successes.flatMap(row => row.voiceToPlayMs != null &&
    Number.isFinite(row.voiceToPlayMs) && row.voiceToPlayMs >= 0 ? [row.voiceToPlayMs] : [])
  return {
    first_voice: Number(!!first), first_reply: Number(!!first && validVoice(first)),
    three_rounds: Number(successes.length >= 3), capped: voice.filter(row => row.capped).length,
    voices: successes.length, submitted: voice.length,
    latencySum: latencies.reduce((sum,value) => sum+value,0), latencySamples: latencies.length,
  }
}

function combine(prior: ReturnType<typeof voiceCounts>, current: ReturnType<typeof voiceCounts>) {
  const sum = { ...prior }
  for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += current[key]
  return sum
}
const divide = (a:number,b:number) => b > 0 ? a/b : null

// Per tab, in memory. Only counters and elapsed times are retained. Neither the
// first 100 visible rows nor the capacity of the timing export limits the totals.
export class Journey {
  private prior = voiceCounts([])
  private events = { start:0, restart:0, connected:0, interrupt:0, network_error:0, end:0,
    summary:0, rehearsal:0, scenario:0, reconnect:0 }
  private reached = 0
  private eligible = 0
  private current = { connected:false, available:false, rehearsed:false, ended:false }
  private runningSince: number | null = null
  private elapsed = 0

  begin(rows:TurnMetrics[], kind:'start'|'restart'|'scenario'|'reconnect') {
    this.prior = combine(this.prior,voiceCounts(rows))
    this.current = { connected:false, available:false, rehearsed:false, ended:false }
    this.elapsed = 0
    this.runningSince = null
    if (kind === 'restart') this.events.restart++
    this.events[kind === 'restart' ? 'start' : kind]++
  }
  connection(now:number) {
    if (this.current.ended) return
    if (!this.current.connected) this.events.connected++
    this.current.connected = true
    this.resume(now)
  }
  resume(now:number) {
    if (this.current.connected && !this.current.ended && this.runningSince==null) this.runningSince = now
  }
  duration(now:number) {
    return this.elapsed + (this.runningSince==null ? 0 : Math.max(0, now-this.runningSince))
  }
  pause(now:number) {
    this.elapsed = this.duration(now)
    this.runningSince = null
  }
  end(now:number) {
    if (this.current.ended) return
    this.pause(now)
    this.current.ended = true
    this.events.end++
    this.events.summary++
  }
  event(name:'interrupt'|'network_error'|'summary') { this.events[name]++ }
  offer() {
    if (!this.current.ended || this.current.available) return
    this.current.available = true
    this.eligible++
  }
  rehearse() {
    if (!this.current.available) return
    if (!this.current.rehearsed) this.reached++
    this.current.rehearsed = true
    this.events.rehearsal++
  }
  snapshot(rows:TurnMetrics[]) {
    const {submitted, voices, latencySum, latencySamples, ...milestones} = combine(this.prior,voiceCounts(rows))
    const events = { ...this.events, ...milestones }
    const sessions = events.start + events.scenario + events.reconnect
    return {
      events, sessions, submitted, voices, latencySamples, eligible:this.eligible, rehearsed:this.reached,
      rates: {
        completion: divide(events.three_rounds,sessions),
        speaking: divide(events.first_voice,events.connected),
        reply: divide(events.first_reply,events.first_voice),
        rounds: divide(voices,sessions),
        capped: divide(events.capped,submitted),
        latency: divide(latencySum,latencySamples),
        rehearsal: divide(this.reached,this.eligible),
      },
    }
  }
}
export type JourneySnapshot = ReturnType<Journey['snapshot']>

