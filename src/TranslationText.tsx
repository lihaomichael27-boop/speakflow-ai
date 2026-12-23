import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { ChatTurn } from './types'
import { PracticeTranslations, translationKey } from './utils/translations'

interface Props {
  store: PracticeTranslations
  session: string
  turn: ChatTurn
  source: 'caption'|'history'|'single'
  active: boolean
  onLayout?: ()=>void
  captionText?: string
}
const failure:Record<string,string>={
  quota:'翻译额度不足', permission:'翻译暂未获授权', config:'翻译配置未就绪',
  rate_limit:'翻译请求较多', timeout:'翻译超时', invalid:'这段内容暂时无法翻译',
  paused:'翻译已暂停',
}

export function TranslationText({store,session,turn,source,active,onLayout,captionText}:Props){
  const ref=useRef<HTMLDivElement>(null)
  const key=translationKey(turn,session)
  const result=useSyncExternalStore(store.subscribe,()=>store.read(key))
  const english=turn.text.trim()
  const eligible=turn.role==='assistant' && !!english
  // Do not ask for a new translation of a cancelled caption. The user can
  // still translate exactly the received text by opening its history row.
  const allow=active && eligible && !(source==='caption' && turn.interrupted)

  useLayoutEffect(()=>{
    if(!allow || import.meta.env.VITE_OFFLINE_REVIEW==='true')return
    const request=()=>store.watch(key,english,source)
    if(source!=='history')return request()
    const row=ref.current?.closest('article')
    const list=row?.closest('.historyList')
    if(!row||!list)return
    let release:(()=>void)|undefined
    let stopped=false
    // Hand off a pending single translation before a later observer callback.
    if(store.inFlight(key)){
      const box=row.getBoundingClientRect(), viewport=list.getBoundingClientRect()
      if(box.bottom>viewport.top && box.top<viewport.bottom)release=request()
    }
    const observer=new IntersectionObserver(entries=>{
      if(stopped)return
      if(entries.at(-1)?.isIntersecting)release??=request()
      else{release?.();release=undefined}
    },{root:list})
    observer.observe(row)
    return ()=>{stopped=true;observer.disconnect();release?.()}
  },[store,key,english,source,allow])

  useLayoutEffect(()=>{onLayout?.()},[result,onLayout])
  if(!eligible || (!allow && !result))return null
  return <div ref={ref} className="zh" lang="zh-CN">
    {result?.kind==='ready' ? <span className="translation-text">{captionText ?? result.text}</span>
      : result?.kind==='failed' ? <span className="translation-status">
        {failure[result.reason]??'翻译暂不可用'}
        {allow&&result.reason!=='invalid'&&<button type="button" className="translation-retry"
          aria-label="重试这条翻译" onClick={()=>store.retry(key)}>重试</button>}
      </span> : <span className="translation-status" role="status">翻译中…</span>}
  </div>
}

