// This module fully replaces @spatius/avatarkit at bundle time.
import { install } from './runner.js'
const config = {
  appId:'local', avatarId:'clara', ready:true, missing:[], invalid:[],
  region:'auto', sampleRate:24000, serverPort:8090, asrModel:'qwen3-asr-flash', llmModel:'fixture', ttsModel:'fixture',
  characters: [
    {id:'clara',name:'Clara',gender:'female',role:'Mock'},
    {id:'halima',name:'Halima',gender:'female',role:'Mock'},
    {id:'kian',name:'Kian',gender:'male',role:'Mock'},
    {id:'julian',name:'Julian',gender:'male',role:'Mock'},
  ],
  scenarios: [
    {id:'interview',title:'海外 AI 产品与增长面试'}, {id:'daily_talk',title:'高频海外生活与社交闲聊'},
    {id:'biz_pitch',title:'出海商务合作与客户沟通'},
  ].map(s => ({...s, badge:s.id,description:'隔离测试',greeting:'[greet]',quickPrompts:['[text fixture]']}))
}
// Configuration is read on initial render now. Arm faults before React mounts.
const incident=new URLSearchParams(location.search).get('incident')
const isolated=parent!==window && incident!==null
if(isolated && incident==='double') config.avatarId='kian'
const sentinel='PRIVATE_FIXTURE_DETAIL'
const bridge = { config, sent:[], errors:[], loaded:'', processor:null, tracks:0, maxTracks:0,
  sdkFrames:0, endFrames:0, stops:0, views:0, controller:null, sockets:0, socket:null,
  activeViews:0, maxViews:0, activeSockets:0, maxSockets:0, contexts:0, maxContexts:0,
  fault:isolated?incident:'', starts:0, loads:0, grants:0, configReads:0, tokenReads:0, tokens:0, leaked:false,
  closedControllers:0, cleanups:0, dictations:0, cancelledLoads:0, audioAttempts:0,
  rehearsals:[], rehearsalText:'', translations:[], translationMode:'ready' }
addEventListener('error', () => bridge.errors.push('脚本异常'))
addEventListener('unhandledrejection', () => bridge.errors.push('未处理的拒绝'))
const timers = new Map()
if (isolated) {
  // The parent runs a fresh production-shaped React entry for each fault. Its timers
  // stay real. Only a selected pending deadline in this child can be advanced.
  window.__isolated = bridge
  document.getElementById('lab').hidden = true
  const originalTimeout = window.setTimeout.bind(window)
  const originalClear = window.clearTimeout.bind(window)
  const originalNow = Date.now
  let offset=0
  Date.now=()=>originalNow()+offset
  window.setTimeout=(fn,ms,...args)=>{
    if(typeof fn!=='function'||ms<1000||!Number.isFinite(ms)) return originalTimeout(fn,ms,...args)
    const fire=()=>{timers.delete(id);fn(...args)}
    const id=originalTimeout(fire,ms)
    timers.set(id,{ms,fire})
    return id
  }
  window.clearTimeout=id=>{timers.delete(id);originalClear(id)}
  bridge.pendingDeadlines=()=>Array.from(timers.values(),t=>t.ms)
  bridge.hasDeadline=ms=>Array.from(timers.values()).some(t=>ms==='token'?t.ms>600000:Math.abs(t.ms-ms)<50)
  bridge.fireDeadline=ms=>{
    const pair=Array.from(timers.entries()).find(([,t])=>ms==='token'?t.ms>600000:Math.abs(t.ms-ms)<50)
    if(!pair) throw Error('未找到预期的超时计时器 '+ms)
    const [id,timer]=pair
    originalClear(id)
    if(ms==='token') offset+=3600001
    timer.fire()
  }
  bridge.expire=()=>{offset+=3600001}
  const containsSecret=s=>typeof s==='string' && (s.includes(sentinel)||s.includes('isolated-token-'))
  for (const key of ['debug','info','log','warn','error']) {
    const write=console[key].bind(console)
    console[key]=(...args)=>{
      if(args.some(value=>{
        if(containsSecret(value)||containsSecret(value?.message)) return true
        try {return containsSecret(JSON.stringify(value))} catch {return false}
      })) bridge.leaked=true
      else write(...args)
    }
  }
  new MutationObserver(records=>{
    if(containsSecret(document.getElementById('root').innerHTML) ||
       records.some(r=>containsSecret(r.oldValue))) bridge.leaked=true
  }).observe(document.getElementById('root'),{childList:true,subtree:true,characterData:true,characterDataOldValue:true})
}
// Keep a provider promise outstanding until the runner explicitly releases it.
// The test can release it after the original session has already failed.
function pending(name,produce,signal) {
  return new Promise((resolve,reject)=>{
    bridge.blocked=name
    bridge.release=()=>{
      bridge.blocked=null
      bridge.release=null
      if(!signal?.aborted) resolve(produce())
    }
    signal?.addEventListener('abort',()=>reject(new DOMException(sentinel,'AbortError')),{once:true})
  })
}
export const AvatarSDK = {
  async initialize(){ if(bridge.fault==='initHang') return pending('init',()=>{}) },
  setSessionToken(value){ if(!value) throw Error('empty fixture token'); bridge.tokens++ },
  cleanup(){bridge.cleanups++},
}
export const AvatarManager = {shared:{
  async load(id,progress){
    bridge.loads++
    if(bridge.fault==='wrongAvatar') return {id:'other-avatar'}
    if(bridge.fault==='assetError') throw Error(sentinel)
    if(bridge.fault==='assetHang') return pending('asset',()=>{progress({progress:1});return {id}})
    progress({progress:1})
    return {id}
  },
  cancelLoad(){bridge.cancelledLoads++},
}}
export const DrivingServiceMode = {direct: 1}, LogLevel = {warning: 1,off: 0}
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}})
window.fetch = async (url,options={}) => {
  const {pathname:path,origin,search}=new URL(url,location.href)
  if (origin!==location.origin || search || !['/api/config','/api/session-token','/api/rehearsal','/api/translate'].includes(path)) {
    bridge.errors.push('未知请求')
    throw Error('unexpected HTTP')
  }
  if(path==='/api/translate'){
    const {method,body,signal}=options
    const payload=JSON.parse(body)
    const translation='模拟译文第'+(bridge.translations.length+1)+'条'
    const call={payload,signal,translation}
    bridge.translations.push(call)
    if(method!=='POST'||new Headers(options.headers).get('content-type')?.split(';')[0]!=='application/json'||
      Object.keys(payload).join()!=='text'||typeof payload.text!=='string'||!payload.text.trim()){
      bridge.errors.push('翻译应仅提交单条英文原文')
      return json({code:'invalid'},400)
    }
    if(bridge.translationMode==='fail')return json({code:'unavailable',error:sentinel},502)
    // Deliberately permit a late completion even when the caller has aborted.
    if(bridge.translationMode==='hold')return new Promise(resolve=>{
      call.release=()=>resolve(json({translation}))
    })
    return json({translation})
  }
  if(path==='/api/rehearsal'){
    const {method,body,signal}=options
    bridge.rehearsals.push({method,body,signal,contentType:new Headers(options.headers).get('content-type'),
      tracks:bridge.tracks,contexts:bridge.contexts})
    const text=bridge.rehearsalText
    if(bridge.fault==='rehearsalError') return json({code:'unavailable',error:sentinel},503)
    // Simulate a late provider response even after abort. The caller must
    // actually abort its signal AND refuse updates from a stale recorder.
    if(bridge.fault==='rehearsalHang') return pending('rehearsal',()=>json({text}))
    return json({text})
  }
  if(path==='/api/config'){
    bridge.configReads++
    if(bridge.fault==='missing') return json({...config,ready:false,missing:['SPATIUS_API_KEY']})
    if(bridge.fault==='invalid') return json({...config,ready:false,invalid:['SERVER_PORT']})
    if(bridge.fault==='configHang') return pending('config',()=>json(config),options.signal)
    if(bridge.fault==='configError') throw new Error(sentinel)
    return json(config)
  }
  bridge.tokenReads++
  const token=()=>json({sessionToken:'isolated-token-'+bridge.tokenReads, avatarId:config.avatarId,
    region:config.region, expiredAt:new Date(Date.now()+(bridge.fault==='expired'?-1000:3600000)).toISOString()})
  if(bridge.fault==='tokenHang') return pending('token',token,options.signal)
  if(bridge.fault==='tokenQuota') return json({code:'quota',detail:sentinel},402)
  if(bridge.fault==='tokenError') return json({error:'令牌签发失败',code:'TOKEN_FAILED',detail:sentinel},502)
  return token()
}
window.WebSocket = class {
  static CONNECTING=0; static OPEN=1; static CLOSING=2; static CLOSED=3
  readyState=0
  constructor() {
    bridge.sockets++
    bridge.socket = this
    bridge.maxSockets=Math.max(bridge.maxSockets,++bridge.activeSockets)
    if(bridge.fault==='socketHang') return
    queueMicrotask(()=>{if(this.readyState===0){this.readyState=1;this.onopen?.()}})
  }
  send(raw){
    if(this.readyState!==1) throw Error('closed socket')
    bridge.sent.push(JSON.parse(raw))
  }
  close(){
    if(this.readyState===3) return
    bridge.activeSockets--
    this.readyState=3
    this.onclose?.({code:1006,reason:sentinel})
  }
}
bridge.emit = ({sessionId,turnId}, body) =>
  bridge.socket.onmessage({data:JSON.stringify({sessionId,turnId,...body})})
export class AvatarView {
  constructor({id}){
    bridge.views++
    bridge.maxViews=Math.max(bridge.maxViews,++bridge.activeViews)
    bridge.loaded = id
    let seq = 0
    const controller = {
      async initializeAudioContext(){
        bridge.audioAttempts++
        if(bridge.fault==='gesture' && bridge.audioAttempts===1) throw new DOMException(sentinel,'NotAllowedError')
      },
      async start(){
        bridge.starts++
        const connected=()=>controller.onConnectionState?.('connected')
        if(['double','startHang'].includes(bridge.fault)) return pending('start',connected)
        connected()
      },
      close(){bridge.closedControllers++;controller.onConnectionState?.('disconnected')},
      interrupt(){bridge.stops++; seq++; controller.onConversationState?.('idle')},
      getAudioTime(){return bridge.audioTime ?? 0},
      send(bytes,end){
        if(end) {
          if(bytes.byteLength) bridge.errors.push('nonempty terminal frame')
          bridge.endFrames++
        } else {
          if(!bytes.byteLength || bytes.byteLength%2) bridge.errors.push('invalid PCM')
          bridge.sdkFrames++
          controller.onConversationState('playing')
        }
        const sdkId = id + '-' + seq
        if(end) seq++
        return sdkId
      }
    }
    this.controller = bridge.controller = controller
    if(bridge.fault==='noFrame') bridge.lateFrame=()=>this.onFirstRendering?.()
    else queueMicrotask(()=>{
      if(bridge.fault==='beforeStart') bridge.expire()
      this.onFirstRendering?.()
    })
  }
  dispose(){if(!this.disposed){this.disposed=true;bridge.activeViews--}}
}
function grant(){
  bridge.tracks++
  bridge.maxTracks = Math.max(bridge.maxTracks, bridge.tracks)
  let stopped = false
  const track = {stop(){if(!stopped){stopped=true;bridge.tracks--}},getSettings(){return {echoCancellation:true}}}
  return {getTracks:()=>[track], getAudioTracks:()=>[track]}
}
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
  async getUserMedia(){
    bridge.grants++
    if(bridge.fault==='denied') throw new DOMException(sentinel,'NotAllowedError')
    if(bridge.fault==='micHang') return pending('mic',grant)
    return grant()
  }
}})
window.AudioContext=class {
  state='running'; sampleRate=48000
  constructor(){bridge.maxContexts=Math.max(bridge.maxContexts,++bridge.contexts)}
  createMediaStreamSource(){return {connect(){},disconnect(){}}}
  createScriptProcessor(){
    return bridge.processor={connect(){},disconnect(){}}
  }
  async close(){if(this.state!=='closed'){this.state='closed';bridge.contexts--}}
}
window.SpeechRecognition = window.webkitSpeechRecognition = class {
  start(){
    bridge.dictations++
    bridge.dictation=this
    if(bridge.fault!=='dictationHang') queueMicrotask(()=>this.onstart?.())
  }
  abort(){this.aborted=true;this.onend?.()}
}
if(!isolated) install(bridge)
