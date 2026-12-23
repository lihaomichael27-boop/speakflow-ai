import { type ReactNode, type Ref, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, Portrait, goals } from './Studio'
import { learn, compareExpression, type Evidence, type Suggestion } from './utils/learning'
import { useRehearsal } from './useRehearsal'
import type { CharacterInfo, ScenarioInfo } from './types'

const sources = { voice:'语音转写', text:'文字输入', dictation:'浏览器听写' }
const verdicts = {
  adopted:'这次用上了推荐表达。',
  retry:'这次还是原来的说法。对照推荐句再试一次。',
  uncertain:'这次的内容有变化，无法可靠判断。可以围绕原来的意思再试一次。',
}
type Verdict = {kind:keyof typeof verdicts|'error';text:string}
type Rehearsal = ReturnType<typeof useRehearsal>

export function formatDuration(ms:number) {
  const seconds = Math.max(0,Math.floor(ms/1000))
  return Math.floor(seconds/60)+' 分 '+String(seconds%60).padStart(2,'0')+' 秒'
}
function Result({result,typed}:{result:Verdict;typed?:boolean}) {
  return <div role="status" className="rehearse-result" data-result={result.kind}>
    {result.kind==='error' ? result.text : <>
      <small>{typed?'这次试写':'这次转写'}</small>
      <p lang="en">{result.text}</p>
      <strong>{verdicts[result.kind]}</strong>
    </>}
  </div>
}

// Leave quoted words intact. Highlight only the changed middle, using the
// identical prefix and suffix from the evidence and the suggested sentence.
function Phrase({text,other}:{text:string;other:string}) {
  const a=text.split(/(\s+)/), b=other.split(/(\s+)/)
  let start=0, tail=0
  while(start<a.length && a[start]===b[start]) start++
  while(tail<Math.min(a.length,b.length)-start && a.at(-1-tail)===b.at(-1-tail)) tail++
  return <>{a.slice(0,start).join('')}<mark>{a.slice(start,a.length-tail).join('')}</mark>{a.slice(a.length-tail).join('')}</>
}

function WriteAgain({item}:{item:Suggestion}) {
  const [text,setText]=useState('')
  const [answer,setAnswer]=useState<Verdict>()
  return <form className="retry-writing" onSubmit={e=>{
    e.preventDefault()
    if (text.trim()) setAnswer({kind:compareExpression(item,text),text:text.trim()})
  }}>
    <label htmlFor={item.id+'-again'}>再写一次</label>
    <div>
      <input id={item.id+'-again'} autoComplete="off" value={text} lang="en" maxLength={800}
        placeholder="用推荐表达重写这句话" onChange={e=>{setText(e.target.value); setAnswer(undefined)}}/>
      <button className="ghost-btn" disabled={!text.trim()}>检查表达</button>
    </div>
    {answer && <Result result={answer} typed/>}
  </form>
}

function SpeakAgain({item,audio}:{item:Suggestion;audio:Rehearsal}) {
  const busy=audio.id===item.id
  const outcome=audio.results[item.id]
  return <>
    {busy ? <div className="record-row">
      <span role="status">{audio.phase==='permission'?'等待麦克风授权…': audio.phase==='sending'?'正在识别这句话…':
        audio.phase==='ready'?'已停止录音，等待提交':`录音中 · ${audio.seconds.toFixed(1)} / 15 秒`}</span>
      {(audio.phase==='recording'||audio.phase==='ready') && <button className="rehearse-send primary-btn" onClick={()=>void audio.send()}><Icon name="send" size={16}/>提交复练</button>}
      <button className="rehearse-cancel ghost-btn" onClick={audio.cancel}>取消</button>
    </div> : <>
      <div className="record-row"><button className="rehearse-btn" disabled={!!audio.id} onClick={()=>void audio.begin(item)}><Icon name="mic" size={16}/>再说一次</button>
        <small>最长 15 秒，提交后用百炼识别</small></div>
      {outcome && <Result result={outcome}/>}
    </>}
  </>
}

type ReviewProps = {
  scene:ScenarioInfo
  teacher:CharacterInfo
  words:Evidence[]
  voice:number
  duration:number
  live?:boolean
  offline:boolean
  offered:()=>void
  submitted:()=>void
}

function reviewFor(scene:string,words:Evidence[]) {
  try { return learn(scene,words) } catch { return null }
}

type ReviewView = {
  onDismiss?:()=>void
  onHistory?:()=>void
  actions?:ReactNode
  editor?:ReactNode
  paperRef?:Ref<HTMLDivElement>
}
export function ReviewBody({scene,teacher,words,voice,duration,live,offline,submitted,offered,
  onDismiss,onHistory,actions,editor,paperRef}:ReviewProps & ReviewView) {
  const report=useMemo(()=>reviewFor(scene.id,words),[scene.id,words])
  const audio=useRehearsal(!live && !offline,submitted)
  const items=report?.suggestions ?? []
  const hasOffer=!live && !offline && items.length>0
  const sent=useRef(false)
  useEffect(()=>{
    if (hasOffer && !sent.current) { sent.current=true; offered() }
  },[hasOffer,offered])
  const keep=report?.keep
  const task=goals[scene.id] ?? goals.interview
  const nextGoal=<section className="next-goal">
    <h3><Icon name="target" size={17}/>下一次练习目标</h3>
    <p>{report?.goal || task.help}</p>
  </section>
  return <article className="learning-review" aria-label="练习总结">
    <div className="review-summary">
      {live ? <>
        <header className="review-title">
          <h2>阶段小结</h2>
          {onDismiss && <button className="ib" aria-label="关闭阶段小结，保持麦克风关闭" onClick={onDismiss}><Icon name="close"/></button>}
        </header>
        <span className="review-kicker"><Icon name="pause" size={15}/>收音与计时已暂停 · 仍在连接</span>
      </> : offline ? editor :
        <header className="review-title">
          <span className="review-tutor"><Portrait person={teacher}/></span>
          <div><span className="review-kicker">练习已结束</span><h2>本次练习总结</h2></div>
        </header>}
      {!offline && <div className="review-facts">
        <strong>{scene.title} · {teacher.name}</strong>
        <span><Icon name="wave" size={16}/>有效语音 <b>{voice}</b> 轮</span>
        <span className="review-duration"><Icon name="clock" size={15}/>{formatDuration(duration)}</span>
      </div>}
      {onHistory && <button className="showlog" onClick={onHistory}>
        <Icon name="chat" size={17}/>{offline?'查看刚才的示例对话':'对话记录'}<Icon name="next" size={14}/>
      </button>}
      {!live && !offline && nextGoal}
      {actions}
    </div>
    <div className="review-paper" ref={paperRef}>
      {offline && <header className="review-title">
        <div><span className="review-kicker">离线试写 · {teacher.name}</span><h2>表达练习总结</h2></div>
        <small>已输入 {words.length} 句</small>
      </header>}
      {!report ? <div className="review-empty" role="alert">暂时无法整理表达建议。你仍然可以查看记录或重新练习。</div> :
        !words.length ? <div className="review-empty">
          <Icon name={offline?'chat':'mic'} size={25}/>
          <h3>{offline?'先写一句你的回答':'本次没有可复盘的个人表达'}</h3>
          <p>{offline ? task.help : '开场白和快捷句不参与总结。下次试着用自己的话回答，或直接输入英语。'}</p>
        </div> : <>
          {!!items.length && <section className="suggestions">
            {items.length>1 && <h3>表达建议 <small>{items.length} 条</small></h3>}
            {items.map(item=><div className="suggestion" key={item.id}>
              <div className="quote-label">你的原句 · {sources[item.source]}</div>
              <p className="original" lang="en"><Phrase text={item.original} other={item.recommended}/></p>
              <div className="quote-label accent"><Icon name="next" size={15}/>推荐表达</div>
              <p className="recommended" lang="en"><Phrase text={item.recommended} other={item.original}/></p>
              <div className="explanation"><Icon name="light" size={16}/><span>{item.reason}</span></div>
              {!live && (offline ? <WriteAgain item={item}/> : <SpeakAgain item={item} audio={audio}/>)}
            </div>)}
            {live && <small>结束本次练习后可逐句录音复练。</small>}
          </section>}
          {!items.length && <p className="review-neutral">{report.tip}</p>}
          {keep && <section className="review-keep">
            <h3><Icon name="check" size={18}/>值得保留的表达 <small>{sources[keep.source]}</small></h3>
            <p lang="en">{keep.text}</p>
          </section>}
        </>}
      {(live || offline) && nextGoal}
      <p className="review-footnote">{offline ? '仅分析你在此输入的文字，不调用麦克风，不计入真实练习。'
        : '建议由本机根据本次原句整理，仅覆盖部分常见表达，不评估发音。'}</p>
    </div>
  </article>
}

type FinishedProps = ReviewProps & {
  onHistory?:()=>void
  restart:()=>void
  home:()=>void
}
export function FinishedReview(props:FinishedProps) {
  const [draft,setDraft]=useState('')
  const [revision,setRevision]=useState(0)
  const [examples,setExamples]=useState<Evidence[]>([])
  const reviewRef=useRef<HTMLDivElement>(null)
  const offline=props.offline
  const task=goals[props.scene.id] ?? goals.interview
  const lines=draft.split(/\r?\n/).map(text=>text.trim()).filter(Boolean)
  const bad=lines.length>8 || lines.some(text=>text.length>800)
  const edited=examples.length>0 && (examples.length!==lines.length || lines.some((line,i)=>line!==examples[i]?.text))
  function update(input:string[]) {
    const next=revision+1
    setRevision(next)
    setExamples(input.map((text,i)=>({id:'written-'+next+'-'+i,source:'text',text})))
    requestAnimationFrame(()=>{
      if (!reviewRef.current) return
      reviewRef.current.scrollTop=0
      if(input.length && window.innerWidth<=760) reviewRef.current.scrollIntoView({block:'start'})
    })
  }
  const actions=(
    <div className="review-actions">
      <button className="ghost-btn home-btn" onClick={props.home}><Icon name="back" size={15}/>返回设置</button>
      <button className="primary-btn restart-session-btn" onClick={props.restart}><Icon name="restart" size={18}/>{offline?'重新预览':'再练一次'}</button>
    </div>
  )
  const editor=offline ? <aside className="writing-panel">
    <h2><Icon name="chat" size={20}/>写下你的回答</h2>
    <p>{task.sub}</p>
    <ol className="goal-steps">{task.steps.map(hint=><li key={hint}>{hint}</li>)}</ol>
    <form onSubmit={e=>{e.preventDefault(); if(lines.length && !bad) update(lines)}}>
      <label htmlFor="review-draft">英语原句</label>
      <textarea value={draft} id="review-draft" lang="en" autoComplete="off" spellCheck={false}
        maxLength={6400} rows={5} placeholder="每行一句，试试刚才想到的英文表达" onChange={e=>setDraft(e.target.value)}/>
      <small role="status">{bad?'最多 8 行，每行不超过 800 个字符。':edited?'原句已修改。重新生成后，才会更新上次的总结。':'最多 8 行，仅保留在当前页面。'}</small>
      <button className="primary-btn" disabled={!lines.length||bad}>生成总结<Icon name="next" size={16}/></button>
    </form>
    {examples.length>0 && <button className="clear-writing" onClick={()=>{setDraft('');update([])}}>清空试写和总结</button>}
  </aside> : null
  return <main className={`review-layout${offline?' written':''}`}>
    <ReviewBody {...props} words={offline?examples:props.words} paperRef={reviewRef} actions={actions} editor={editor}/>
  </main>
}
