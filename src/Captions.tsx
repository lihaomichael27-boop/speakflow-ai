import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ChatTurn } from './types'
import { captionPages, pageIndex, type CaptionPage, type CaptionCue } from './utils/captionPages'
import { Icon } from './Studio'
import { TranslationText } from './TranslationText'
import { translationKey, type PracticeTranslations } from './utils/translations'

// Only the walkthrough may use local example translations. Live English
// stays untouched even if it happens to be identical to an example.
const examples = import.meta.env.VITE_OFFLINE_REVIEW === 'true' ? new Map([
  ['Hi, welcome to the interview. Could you tell me about a recent project and your role in it?', '欢迎参加面试。能介绍一下你最近做的项目和你在其中的职责吗？'],
  ['What part of Fern did you work on?', '你负责 Fern 的哪一部分？'],
  ['What did you change about the sign-up process?', '你对注册流程做了哪些调整？'],
  ['That’s a clear improvement. What happened to sign-up completion after that change?', '这是一个明显的改进。调整之后，注册完成率有什么变化？'],
  ['Hey, good to see you! Got any plans for the weekend?', '嗨，很高兴见到你！周末有什么计划吗？'],
  ['A quiet weekend sounds nice. How do you usually unwind?', '安静地过个周末听起来不错。你平时怎么放松？'],
  ['Thanks for joining the call. What problem would your product solve for our team?', '感谢你参加这次通话。你们的产品能为我们团队解决什么问题？'],
  ['That could save us some time. How would pricing work for a small team?', '这能帮我们节省时间。小型团队怎么收费？'],
]) : undefined

export const translation = (turn: ChatTurn) =>
  turn.role==='assistant' ? examples?.get(turn.text) : undefined

type Props = {
  store: PracticeTranslations
  session: string
  turn?: ChatTurn
  historyOpen: boolean
  bilingual: boolean
  showFull: () => void
  playing?: boolean
  completed?: boolean
  audioTime?: () => number
}

export function Captions(props: Props) {
  if (!props.turn) return null
  return <TurnCaptions key={JSON.stringify([props.session,props.turn.id,props.turn.text])}
    {...props} turn={props.turn}/>
}

// Measure within the active layout so line breaks also work with Chinese,
// narrow screens, font scaling and changes in the width of the transcript.
function paginate(line:HTMLElement | null, text:string, english:string, cues?:CaptionCue[], followEnglish=false) {
  if (!line || !line.clientWidth || !text) return [{text,startMs:0}]
  const probe = line.cloneNode(false) as HTMLElement
  const style = getComputedStyle(line)
  const maxHeight = parseFloat(style.lineHeight) * parseInt(style.webkitLineClamp,10) + 1
  if (!Number.isFinite(maxHeight)) return [{text,startMs:0}]
  probe.setAttribute('aria-hidden','true')
  Object.assign(probe.style, {visibility:'hidden',position:'absolute',pointerEvents:'none',
    display:'block',width:style.width,maxWidth:'none',height:'auto',webkitLineClamp:'unset'})
  line.after(probe)
  try {
    return captionPages(text,english,cues,sample=>{
      probe.textContent=sample
      return probe.scrollHeight<=maxHeight
    },followEnglish)
  } finally { probe.remove() }
}

type Pages = {en:CaptionPage[];zh:CaptionPage[]}
function TurnCaptions({turn,store,session,bilingual,historyOpen,showFull,playing,completed,audioTime}:
  Props & {turn: NonNullable<Props['turn']>}) {
  const host=useRef<HTMLDivElement>(null)
  const english=turn.text.trim()
  const teacher=turn.role==='assistant'
  const enabled=bilingual&&teacher
  const key=translationKey(turn,session)
  const result=useSyncExternalStore(store.subscribe,()=>enabled ? store.read(key) : undefined)
  const chinese=!enabled ? '' : translation(turn) ?? (result?.kind==='ready' ? result.text : '')
  const [pages,setPages]=useState<Pages>(()=>({en:[{text:english,startMs:0}],zh:[]}))
  const [index,setIndex]=useState({en:0,zh:0})
  const clock=useRef(0)
  const running=teacher && playing && !completed && !turn.interrupted && !turn.failed
  useLayoutEffect(()=>{
    const box=host.current
    if (!box) return
    const en=box.querySelector<HTMLElement>('.en')
    const zh=box.querySelector<HTMLElement>('.translation-text')
    let lastSize=''
    const measure=()=>{
      const size=[en,zh].map(line=>line && [line.clientWidth,getComputedStyle(line).fontSize,
        getComputedStyle(line).lineHeight,getComputedStyle(line).webkitLineClamp].join('/')).join('|')
      if(size===lastSize)return
      lastSize=size
      const original=paginate(en,english,english,turn.cues)
      setPages({en:original,zh:paginate(zh,chinese,english,turn.cues,original.length>1)})
    }
    measure()
    const observer=new ResizeObserver(measure)
    if(en)observer.observe(en)
    if(zh)observer.observe(zh)
    window.addEventListener('resize',measure)
    return ()=>{observer.disconnect();window.removeEventListener('resize',measure)}
  },[english,chinese,historyOpen,bilingual,turn.cues])

  useLayoutEffect(()=>{
    let at=performance.now()
    const tick=()=>{
      if (running) {
        const now=performance.now()
        let seconds: number | undefined
        try { seconds=audioTime?.() } catch { return }
        if (seconds!=null && Number.isFinite(seconds)) clock.current=Math.max(clock.current,1000*seconds)
        else clock.current+=now-at
        at=now
      }
      const en=pageIndex(pages.en,clock.current,!!completed)
      const zh=pageIndex(pages.zh,clock.current,!!completed)
      setIndex(prev=>prev.en===en && prev.zh===zh ? prev : {en,zh})
    }
    tick()
    if (!running || (pages.en.length===1 && pages.zh.length===1)) return
    const timer=window.setInterval(tick,100)
    return ()=>window.clearInterval(timer)
  },[running,completed,pages,audioTime])

  const en=pages.en[index.en] ?? pages.en[0]
  const zh=pages.zh[index.zh]?.text || undefined
  const more = pages.en.length>1 || (enabled && pages.zh.length>1)
  return <div ref={host} className={`caption-lines${turn.interrupted?' interrupted':''}`}>
    <p className="en" lang="en">{en.text}</p>
    {enabled&&(import.meta.env.VITE_OFFLINE_REVIEW==='true'
      ? <p className="zh" lang="zh-CN"><span className="translation-text">{zh || chinese || '本条暂无示例译文'}</span></p>
      : <TranslationText store={store} turn={turn} session={session} active source="caption" captionText={zh}/> )}
    {turn.interrupted&&<small>已中断 · 字幕可能未播完</small>}
    {turn.failed&&<small>{turn.completeCaption?'完整字幕 · 语音未播完':'播放未完成 · 字幕可能不完整'}</small>}
    {more&&!historyOpen&&<button className="readall" onClick={showFull}>
      {pages.en.length>1&&<span className="page-count">{index.en+1} / {pages.en.length}</span>}
      查看全文<Icon name="next" size={13}/></button>}
  </div>
}
