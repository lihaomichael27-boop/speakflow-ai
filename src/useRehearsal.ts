import { useLayoutEffect, useRef, useState } from 'react'
import { SmartVoiceRecorder } from './utils/audioPipeline'
import { bounded } from './utils/connection'
import { compareExpression, type Suggestion } from './utils/learning'

type Attempt = {
  item: Suggestion
  controller: AbortController
  recorder: SmartVoiceRecorder
  deadline?: number
  wav?: ArrayBuffer | null
  sending?: boolean
}
type Phase = 'permission'|'recording'|'ready'|'sending'
type Result = { kind: ReturnType<typeof compareExpression> | 'error'; text:string }
const reasons:Record<string,string> = {
  permission:'语音识别服务未获授权，请检查账号权限。', unavailable:'识别服务暂时不可用，请稍后重试。',
  quota:'识别额度不足，复练已停止。', rate_limit:'识别服务繁忙，稍后再试。',
  busy:'已有一段语音正在识别，请稍后再试。', no_speech:'没有识别到清晰的语音，请靠近麦克风再试。',
  invalid_audio:'录音太短或不清晰，请再说一次。', config:'当前未配置复练识别服务。',
  timeout:'识别超时，可以重新录制。', too_long:'录音过长，请在 15 秒内读完短句。',
}
function release(attempt:Attempt) {
  clearTimeout(attempt.deadline)
  attempt.controller.abort()
  attempt.wav = null
  void attempt.recorder.close().catch(()=>{})
}

// One independent recording, only after the avatar session has ended.
// There is no SDK, WebSocket, chat request or synthesized reply for this path.
export function useRehearsal(enabled:boolean, submitted:()=>void) {
  const current = useRef<Attempt|null>(null)
  const [phase,setPhase] = useState<Phase>()
  const [id,setId] = useState<string>()
  const [seconds,setSeconds] = useState(0)
  const [results,setResults] = useState<Record<string,Result>>({})

  useLayoutEffect(()=>{
    function stop() {
      const a=current.current
      current.current=null
      if(a) release(a)
    }
    function leave() { stop(); setId(undefined); setPhase(undefined) }
    window.addEventListener('pagehide',leave)
    return ()=>{ window.removeEventListener('pagehide',leave); stop() }
  },[])

  function cancel() {
    const a=current.current
    current.current=null
    if(a) release(a)
    setId(undefined)
    setPhase(undefined)
  }
  function finish(a:Attempt,result:Result) {
    if(current.current!==a) return
    setResults(prev=>({...prev,[a.item.id]:result}))
    cancel()
  }
  function stopRecording(a:Attempt) {
    if (current.current!==a || a.wav!==undefined || a.sending) return
    clearTimeout(a.deadline)
    a.wav=a.recorder.finishManualCapture()
    void a.recorder.close().catch(()=>{})
    if (!a.wav || a.wav.byteLength<6044) {
      finish(a,{kind:'error',text:reasons.invalid_audio})
      return
    }
    setPhase('ready')
  }

  async function begin(item:Suggestion) {
    if(import.meta.env.VITE_OFFLINE_REVIEW==='true'|| !enabled || current.current) return
    const a:Attempt = {
      item, controller:new AbortController(),
      recorder:new SmartVoiceRecorder({
        mode:'manual', isAvatarSpeaking:()=>false, shouldPauseAutoVad:()=>false,
        onBargeIn:()=>{}, onLevel:()=>{}, onSpeechStart:()=>{}, onUtteranceComplete:()=>{},
        onSpeechProgress:sec=>{
          if(current.current!==a) return
          setSeconds(Math.min(sec,15))
          if(sec>=15) stopRecording(a)
        },
      }),
    }
    current.current=a
    setSeconds(0)
    setId(item.id)
    setPhase('permission')
    try {
      await bounded(a.recorder.open(),30000,a.controller.signal,'mic')
      if(current.current!==a) return
      a.recorder.startManualCapture()
      setPhase('recording')
      a.deadline=window.setTimeout(()=>stopRecording(a),15000)
    } catch {
      finish(a,{kind:'error',text:'麦克风未开启。请检查权限后再试。'})
    }
  }
  async function send() {
    const a=current.current
    if (!a || a.sending || phase==='permission') return
    stopRecording(a)
    if (!a.wav || current.current!==a) return
    a.sending=true
    setPhase('sending')
    submitted()
    const {signal}=a.controller
    try {
      const request=fetch('/api/rehearsal',{method:'POST',headers:{'Content-Type':'audio/wav'},
        body:a.wav,signal,cache:'no-store',redirect:'error'}).then(async res=>{
          const json=await res.json().catch(()=>null)
          if (!res.ok) return {error:typeof json?.code==='string' && Object.hasOwn(reasons,json.code)
            ? reasons[json.code] : '这次识别没有完成，请稍后重试。'}
          const text=typeof json?.text==='string'?json.text.trim():''
          return text ? {text} : {error:reasons.no_speech}
        })
      a.wav=null
      const result=await bounded(request,11000,signal,'timeout')
      if(current.current!==a) return
      if(!result.text) return finish(a,{kind:'error',text:result.error || reasons.no_speech})
      finish(a,{kind:compareExpression(a.item,result.text),text:result.text})
    } catch {
      finish(a,{kind:'error',text:'复练识别未完成，请检查网络后再试。'})
    }
  }
  return { id,phase,seconds,results,begin,send,cancel }
}
