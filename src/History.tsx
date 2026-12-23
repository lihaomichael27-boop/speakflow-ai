import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ChatTurn, CharacterInfo, TurnMetrics } from './types'
import { ms } from './utils/timing'
import { Icon, Portrait } from './Studio'
import { translation } from './Captions'
import { TranslationText } from './TranslationText'
import type { PracticeTranslations } from './utils/translations'
import './History.css'

interface Props {
  open: boolean
  done: boolean
  messages: ChatTurn[]
  teacher: string
  characters: CharacterInfo[]
  byTurn: Map<string,TurnMetrics>
  playing: boolean
  canReplay: boolean
  onReplay: (id:string)=>void
  onClose: ()=>void
  bilingual: boolean
  toggleBilingual: ()=>void
  store: PracticeTranslations
  footer: ReactNode
  onUnread: (value:boolean)=>void
}

const nearEnd=(el:HTMLElement)=>el.scrollHeight-el.clientHeight-el.scrollTop<24
type Position={id:string;offset:number}
function spot(el:HTMLElement,prefer?:string):Position|null{
  const start=el.getBoundingClientRect().top
  const row=Array.from(el.querySelectorAll<HTMLElement>('[data-message]'))
    .find(node=>prefer?node.dataset.message===prefer:node.getBoundingClientRect().bottom>start+1)
  return row ? {id:row.dataset.message!,offset:row.getBoundingClientRect().top-start} : null
}
export function History({open,done,messages,teacher,characters,byTurn,playing,canReplay,onReplay,
  onClose,bilingual,toggleBilingual,store,footer,onUnread}:Props){
  const list=useRef<HTMLDivElement>(null)
  const reading=useRef<Position|null>(null)
  const requested=useRef<Position|null>(null)
  const previous=useRef<string|undefined>(undefined)
  const [expanded,setExpanded]=useState(new Set<string>())
  const [above,setAbove]=useState(false)
  const [newContent,setNewContent]=useState(false)
  const last=messages.at(-1)

  const bottom=useCallback(()=>{
    reading.current=null
    setAbove(false)
    setNewContent(false)
    onUnread(false)
    if(list.current)list.current.scrollTop=list.current.scrollHeight
  },[onUnread])
  const remember=useCallback(()=>{
    const el=list.current
    if(!el||!open)return
    if(nearEnd(el)){reading.current=null;setAbove(false);setNewContent(false);onUnread(false);return}
    reading.current=spot(el)
    setAbove(true)
  },[open,onUnread])

  // Track a message and its visible offset, not raw scrollHeight. The list
  // stays mounted even when it is inert or the live room is resized.
  const restore=useCallback(()=>{
    const el=list.current
    if(!el)return
    const focus=requested.current
    const anchor=focus??reading.current
    if(!anchor){el.scrollTop=el.scrollHeight;return}
    const item=Array.from(el.querySelectorAll<HTMLElement>('[data-message]'))
      .find(node=>node.dataset.message===anchor.id)
    if(!item){bottom();return}
    const bounds=el.getBoundingClientRect()
    el.scrollTop+=item.getBoundingClientRect().top-bounds.top-anchor.offset
    if(focus){
      const zh=item.querySelector('.zh')
      if(zh)el.scrollTop+=Math.max(0,zh.getBoundingClientRect().bottom-bounds.bottom+12)
      requested.current=null
    }
    if(open)remember()
  },[bottom,open,remember])
  useLayoutEffect(()=>{
    if(previous.current && last && previous.current!==last.id && reading.current){
      setNewContent(true)
      onUnread(true)
    }
    previous.current=last?.id
    restore()
  },[last?.id,last?.text,messages.length,expanded,bilingual,restore,done,onUnread])
  useLayoutEffect(()=>{
    if(bilingual)setExpanded(old=>old.size?new Set():old)
  },[bilingual])
  useLayoutEffect(()=>{
    if(!list.current)return
    const resize=new ResizeObserver(restore)
    resize.observe(list.current)
    return ()=>resize.disconnect()
  },[restore])

  function toggleOne(id:string){
    if(list.current)requested.current=spot(list.current,id)
    setExpanded(current=>{
      const next=new Set(current)
      if(next.has(id))next.delete(id)
      else next.add(id)
      return next
    })
  }
  const title=bilingual?'关闭中文翻译':'显示中文翻译'
  return <aside id="logpane" className="chat-column" aria-label="对话记录" inert={!open} aria-hidden={!open}>
    <div className="logtop">
      <div className="logHead">
        <h3>对话记录</h3>
        <button className={`transSwitch${bilingual?' lit':''}`} role="switch" aria-checked={bilingual}
          title={title} aria-label={title} onClick={toggleBilingual}>中文翻译<span className="toggle"/></button>
        <button className="ib closeLog" onClick={onClose} aria-label="关闭对话记录"><Icon name="close"/></button>
      </div>
    </div>
    <div className="flow">
      <div className="chat-messages historyList" ref={list} onScroll={remember} role="log" aria-label="对话与表达建议" tabIndex={0}>
        {!messages.length&&<div className="empty-chat noLog"><Icon name="chat" size={28}/><h4>暂无对话</h4>
          {!done&&<span>开场后，你和外教的对话会显示在这里。</span>}</div>}
        {messages.map(turn=>{
          const mine=turn.role==='user'
          const name=turn.teacher||teacher
          const actor=characters.find(p=>p.name===name)
          const local=expanded.has(turn.id)
          const showChinese=!mine && (bilingual||local)
          const metric=byTurn.get(turn.turnId)
          const latest=turn===last
          return <article key={turn.id} data-message={turn.id}
            className={`line bubble-row ${turn.role} ${mine?'mine':'tutor'}${latest?' newest':''}`}>
            <div className="bubble">
              <div className="bubble-meta identityline">
                {!mine&&actor&&<Portrait person={actor}/>}
                <b>{mine?'你':name}</b>
                {!mine&&latest&&playing&&!turn.interrupted&&<Icon name="wave" size={16}/>}
                <time title={turn.timestamp}>{turn.timestamp.slice(0,5)}</time>
                {!mine&&!bilingual&&<button className={`localT${local?' expanded':''}`}
                  aria-label={local?'收起这条翻译':'显示这条翻译'} aria-expanded={local} onClick={()=>toggleOne(turn.id)}>
                  <Icon name="lang" size={16}/>{local?'收起':'翻译'}
                </button>}
              </div>
              <p lang="en" className="words">{turn.text}</p>
              {showChinese && (import.meta.env.VITE_OFFLINE_REVIEW==='true'
                ? <div className="zh" lang="zh-CN">{translation(turn)??'本条暂无示例译文'}</div>
                : <TranslationText store={store} turn={turn} session={metric?.sessionId??''}
                    source={bilingual?'history':'single'} active={open} onLayout={restore}/>)}
              {turn.interrupted&&<span className="interrupted-tag was"><Icon name="pause" size={13}/>已中断 · 字幕可能未播完</span>}
              {!mine&&(turn.failed||metric?.outcome==='failed')&&<div className="interrupted-tag was">
                {turn.completeCaption?'完整字幕 · 语音未播完':'播放未完成 · 字幕可能不完整'}
                {turn.canReplay&&!done&&<button className="ghost-btn redo" disabled={!canReplay}
                  onClick={()=>onReplay(turn.turnId)}><Icon name="restart" size={15}/>重新播放</button>}
              </div>}
              {!mine&&metric&&<span hidden className="turn-metrics-tag">
                服务端准备 {ms(metric.totalServerMs)} · 语音合成首包 {ms(metric.ttsFirstChunkMs)}
              </span>}
            </div>
          </article>
        })}
      </div>
      {above&&<button className="latestJump" onClick={bottom}>
        <Icon name="down" size={14}/>{newContent?'有新消息 · ':''}回到最新
      </button>}
    </div>
    {footer}
  </aside>
}
