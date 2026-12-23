import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatTurn, TurnMetrics } from '../src/types.js'
import { Journey, ownWords } from '../src/utils/journey.js'

let sequence = 0
function row(patch: Partial<TurnMetrics> = {}): TurnMetrics {
  return { turnId: 'private-turn-'+ ++sequence, sessionId:'private-transport', teacher:'private-teacher',
    scenario:'interview', kind:'voice', outcome:'completed', transcribed:true, answered:true,
    submittedAt:0, receivedAt:30, playingAt:60, stoppedAt:100, ...patch }
}
function line(r:TurnMetrics, role:ChatTurn['role']='user', text='Personal English sentence.'):ChatTurn {
  return { role, turnId:r.turnId, id:r.turnId+role, timestamp:'12:00', text }
}

test('summary evidence preserves exact submitted words, sources and order, including a failed reply',()=>{
  const rows = [
    row({outcome:'failed'}), row({kind:'text'}), row({kind:'dictation'}),
    row({kind:'text',quick:true}), row({kind:'greeting'}), row({kind:'replay'}),
    row({transcribed:false}), row({outcome:'ignored'}), row(),
  ]
  const list = [line(rows[0],'assistant'),line(row()),...rows.map((r,i)=>line(r,'user',i===8?'  ':'I said '+i+'!'))]
  assert.deepEqual(ownWords(list,rows),['voice','text','dictation'].map((source,i)=>({
    source,id:rows[i].turnId,text:'I said '+i+'!',
  })))
  assert.deepEqual(ownWords(list,[]),[])
})

test('no sample has a real zero denominator or a fabricated rate',()=>{
  const j=new Journey()
  assert.ok(Object.values(j.snapshot([]).rates).every(x=>x===null))
  j.begin([],'start')
  j.end(999)
  assert.deepEqual(j.snapshot([]).rates,{
    completion:0, speaking:null, reply:null, rounds:0, capped:null, latency:null, rehearsal:null,
  })
  assert.equal(j.duration(10000),0)
})

test('timer excludes setup, pauses, teacher changes and time spent in the final summary',()=>{
  const j=new Journey()
  j.begin([],'start')
  j.resume(50)
  j.connection(100)
  j.connection(160)
  j.pause(200)
  j.pause(300)
  assert.equal(j.duration(400),100)
  j.resume(500)
  j.pause(550)
  j.connection(1000)
  j.end(1025)
  j.end(1125)
  j.connection(1150)
  assert.equal(j.duration(1200),175)
  const {events}=j.snapshot([])
  assert.deepEqual([events.connected,events.end,events.summary],[1,1,1])
  j.begin([],'restart')
  assert.equal(j.duration(1300),0)
})

test('failed first answer stays failed when a later reply succeeds, exact denominators and measured latency only',()=>{
  const j=new Journey()
  j.begin([],'start')
  j.connection(50)
  const turns=[row({kind:'text'}),row({kind:'dictation'}),row({outcome:'ignored'}),
    row({outcome:'failed',voiceToPlayMs:50}),row({outcome:'interrupted'}),row({capped:true,voiceToPlayMs:300}),
    row({voiceToPlayMs:NaN}),row({voiceToPlayMs:-2}),row({voiceToPlayMs:500}),row()]
  const first=j.snapshot(turns)
  assert.equal(first.submitted,8)
  assert.equal(first.latencySamples,2)
  assert.deepEqual(first.rates,{completion:1,speaking:1,reply:0,rounds:5,capped:1/8,latency:400,rehearsal:null})
  assert.deepEqual(first,j.snapshot(turns))
  j.end(300)
  j.begin(turns,'restart')
  j.connection(350)
  const second=[row({voiceToPlayMs:100})]
  assert.deepEqual(j.snapshot(second).rates,{completion:0.5,speaking:1,reply:0.5,rounds:3,capped:1/9,latency:300,rehearsal:null})
})

test('rehearsal counts eligible practices once, but counts each submission event',()=>{
  const j=new Journey()
  j.begin([],'start')
  j.offer()
  j.rehearse()
  j.event('summary')
  j.end(200)
  assert.equal(j.snapshot([]).eligible,0)
  j.offer()
  j.offer()
  j.rehearse()
  j.rehearse()
  j.begin([],'restart')
  j.end(300)
  j.offer()
  const data=j.snapshot([])
  assert.deepEqual([data.events.summary,data.events.rehearsal,data.eligible,data.rehearsed],[3,2,2,1])
  assert.equal(data.rates.rehearsal,0.5)
})

test('history counts more than 100 turns, retains no teacher, text or session identifiers',()=>{
  const j=new Journey()
  j.begin([],'start')
  j.connection(50)
  const rows=Array.from({length:125},()=>row())
  j.event('interrupt')
  j.begin(rows,'scenario')
  j.connection(60)
  j.event('network_error')
  j.begin([row()],'reconnect')
  j.connection(70)
  const data=j.snapshot([row(),row()])
  assert.equal(data.sessions,3)
  assert.deepEqual([data.voices,data.events.three_rounds,data.events.first_reply],[128,1,3])
  assert.equal(data.rates.completion,1/3)
  assert.deepEqual([data.events.interrupt,data.events.network_error,data.events.scenario,data.events.reconnect],[1,1,1,1])
  assert.doesNotMatch(JSON.stringify([j,data]),/private-|interview|sessionId|turnId|teacher|transcript|caption/)
  for(const value of [...Object.values(data.events),...Object.values(data.rates)]) assert.ok(value===null || Number.isFinite(value))
})
