import type { ChatTurn } from '../types'

// The cache belongs to a single practice. Its keys and the original text never
// leave the page together. Only the tutor's words are sent to the endpoint.
export function translationKey(turn:ChatTurn,session:string) {
  return JSON.stringify([session,turn.teacher,turn.turnId,turn.id,turn.text])
}

type Priority = 'caption' | 'single' | 'history'
const ranks = {caption:0,single:1,history:2}
type Interest = {priority:Priority;text:string}
type Result = {kind:'ready';text:string} | {kind:'failed';reason:string}
type Request = {key:string;controller:AbortController}

const paused: Result = {kind:'failed',reason:'paused'}
const reasons = new Set(['timeout','quota','rate_limit','permission','config','invalid'])

export class PracticeTranslations {
  private cache=new Map<string,Result>()
  private wanted=new Map<string,Set<Interest>>()
  private listeners=new Set<()=>void>()
  private pending?:Request
  private blocked=false
  private scheduled=false

  subscribe=(notify:()=>void)=>{
    this.listeners.add(notify)
    return ()=>{this.listeners.delete(notify)}
  }
  inFlight(key:string){return this.pending?.key===key}
  read=(key:string)=>this.cache.get(key) ?? (this.blocked ? paused : undefined)
  private notify(){this.listeners.forEach(f=>f())}

  watch(key:string,text:string,priority:Priority) {
    const interest={text,priority}
    const group=this.wanted.get(key)??new Set<Interest>()
    group.add(interest)
    this.wanted.set(key,group)
    this.schedule()
    return ()=>{
      group.delete(interest)
      if(!group.size && group===this.wanted.get(key))this.wanted.delete(key)
      this.schedule()
    }
  }

  retry(key:string){
    if(!this.wanted.has(key)||this.read(key)?.kind!=='failed')return
    this.blocked=false
    this.cache.delete(key)
    this.notify()
    this.schedule()
  }

  // A change of speaker or end of practice cancels work. Already translated
  // turns can still be read with their original identities in the recap.
  cancel(){
    this.pending?.controller.abort()
    this.pending=undefined
    this.wanted.clear()
    this.blocked=false
  }

  // React can exchange a single-message subscriber for a caption and log
  // subscriber in the same commit. Coalesce that change before cancelling.
  private schedule(){
    if(this.scheduled)return
    this.scheduled=true
    queueMicrotask(()=>{
      this.scheduled=false
      if(this.pending&&!this.wanted.has(this.pending.key)){
        this.pending.controller.abort()
        this.pending=undefined
      }
      if(this.pending||this.blocked)return
      let best: {key:string;rank:number;text:string}|undefined
      for(const [key,readers] of this.wanted){
        if(this.cache.has(key))continue
        for(const r of readers){
          const rank=ranks[r.priority]
          if(!best||rank<best.rank)best={key,rank,text:r.text}
        }
      }
      if(best)void this.translate(best.key,best.text)
    })
  }

  private async translate(key:string,text:string){
    const job={key,controller:new AbortController()}
    this.pending=job
    const signal=job.controller.signal
    const timeout=setTimeout(()=>job.controller.abort(),10_000)
    let result:Result
    try{
      const response=await fetch('/api/translate',{
        method:'POST',signal,cache:'no-store',redirect:'error',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text}),
      })
      const data=await response.json()
      const zh=typeof data?.translation==='string'?data.translation.trim():''
      if(response.ok && zh && zh.length<=4800)result={kind:'ready',text:zh}
      else result={kind:'failed',reason:reasons.has(data?.code)?data.code:'unavailable'}
    }catch{
      result={kind:'failed',reason:signal.aborted?'timeout':'unavailable'}
    }finally{
      clearTimeout(timeout)
    }
    // An aborted response may still arrive after an explicit new request.
    if(this.pending!==job)return
    this.pending=undefined
    if(this.wanted.has(key)){
      this.cache.set(key,result)
      if(result.kind==='failed'&&result.reason!=='invalid')this.blocked=true
      this.notify()
    }
    this.schedule()
  }
}

