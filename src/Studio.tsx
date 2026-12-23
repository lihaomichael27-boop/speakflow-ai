import type { CharacterInfo, ChatTurn, ScenarioInfo } from './types'
import { useRef, useState } from 'react'
import { newPractice, practiceStats } from './utils/practice'

const icons = {
  clock:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 6v6l4 2',
  lang:'M3 5h12M9 2v3m3 0c-1 5-4 9-9 11M6 9l6 6m0 6 5-12 5 12m-8-4h6',
  down:'M12 4v16m-7-7 7 7 7-7',
  caret:'m6 9 6 6 6-6',
  phone:'M4 4l16 16M3 14c3-5 15-5 18 0l1 3-4 2-2-4M8 15l-2 4-4-2z',
  panel:'M3 4h18v16H3z M15 4v16 M7 8l4 4-4 4',
  keyboard:'M2 5h20v14H2z M6 9h.3M10 9h.3M14 9h.3M18 9h.3M6 12h.3M10 12h.3M14 12h.3M18 12h.3M8 15h8',
  shield:'M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8 12l3 3 5-6',
  eye:'M2 12Q12-3 22 12 12 27 2 12 M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  up:'M12 20V4M5 11l7-7 7 7',
  case:'M3 7h18v13H3z M8 7V4h8v3 M3 11q9 5 18 0 M12 12v3',
  coffee:'M3 9h14v6a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z M17 10h1a3 3 0 0 1 0 6h-1 M5 3v2m5-2v2m5-2v2',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2c-6 6-6 14 0 20 6-6 6-14 0-20',
  check:'m5 12 4 4 10-10',
  wave:'M2 10v5m5-9v12m5-15v18m5-14v10m5-7v4',
  tech:'M2 12h5l3-8 4 16 3-8h5',
  mic:'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0z M5 10v2a7 7 0 0 0 14 0v-2 M12 19v3 M9 22h6',
  mute:'M9 5a3 3 0 0 1 6 0v5M9 9v3a3 3 0 0 0 4.9 2.3 M5 10v2a7 7 0 0 0 12 5 M19 13v-3 M12 19v3 M9 22h6 M2 2l20 20',
  chat:'M21 14a4 4 0 0 1-4 4H9l-6 4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z M8 9h8 M8 13h5',
  light:'M9 17c0-4-4-3.7-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9z M10 21h4',
  send:'m3 10 18-7-7 18-3-8z M11 13 21 3',
  stop:'M6 6h12v12H6z',
  restart:'M3 11a9 9 0 1 1 2 7 M3 4v7h7',
  next:'M9 5l7 7-7 7',
  back:'M15 5l-7 7 7 7',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v5 M12 7v.3',
  chart:'M4 20V9m8 11V4m8 16v-7',
  play:'M6 4l13 8-13 8z',
  close:'M6 6l12 12M6 18 18 6',
  pause:'M8 5v14m8-14v14',
  target:'M21 12a9 9 0 1 1-9-9 M16 12a4 4 0 1 1-4-4 M12 12l9-9m-4-1v5h5',
  settings:'M3 7h4m5 0h9M3 17h9m5 0h4 M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M17 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
}
export function Icon({name,size=18}:{name:keyof typeof icons;size?:number}) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={name==='stop'?'currentColor':'none'} stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]}/></svg>
}

// Verified AvatarView.exportBitmap frames. The zoom applies only to small
// circular portraits. The stage always uses the full, unmodified SDK frame.
const portraitZoom = new Map([
  ['d51ab422-3db7-47cc-afa8-7273b02bc70b', 1.45],
  ['c7069121-8245-4015-9940-82d0dc0c6bda', 1.75],
  ['41c62a7c-993c-4b6b-b6d3-549ce3c8be00', 1.85],
  ['dbb01388-7c57-47bf-ab59-c492caeb9d90', 1.95],
])

export function Portrait({person,stage=false}:{person:CharacterInfo; stage?:boolean}) {
  const [missing, setMissing] = useState('')
  const zoom = portraitZoom.get(person.id)
  return <span aria-hidden="true" className="portrait">
    {zoom && missing !== person.id
      ? <img key={person.id} alt="" draggable={false} src={`/coaches/${person.id}.png`}
          style={stage ? undefined : {transform:`scale(${zoom})`}}
          onError={()=>setMissing(person.id)}/>
      : person.name[0]}
  </span>
}

export const goals: Record<string, {title:string; help:string; sub:string; steps:string[]; reply:string}> = {
  interview: {title:'讲清项目经历', help:'先用一句话说清项目解决了什么问题，再展开你的贡献。', sub:'用 3 轮英语讲清一次项目经历。',
    steps:['你负责了什么？','你做了哪些改变？','最终取得了什么结果？'],
    reply:'That’s a clear improvement. What happened to sign-up completion after that change?'},
  daily_talk: {title:'自然接话与提问', help:'接住对方刚提到的细节，再聊聊自己的周末。', sub:'完成一次自然的英语社交寒暄。',
    steps:['你周末有什么计划？','为什么想这样安排？','你想反问对方什么？'],
    reply:'A quiet weekend sounds nice. How do you usually unwind?'},
  biz_pitch: {title:'回应客户追问', help:'从客户的实际困难说起，挑一个产品优势讲清楚。', sub:'介绍你的产品优势，并回应客户追问。',
    steps:['客户现在遇到什么问题？','你的产品能带来什么好处？','怎样回应价格或交付方面的追问？'],
    reply:'That could save us some time. How would pricing work for a small team?'},
}

const counts = { attemptedVoice:'语音提交', text:'文字输入', quick:'快捷句', greeting:'开场白', dictation:'浏览器听写', replay:'重新播放', invalid:'无效录音', failed:'失败请求', interrupted:'被打断' } as const
type Stats = ReturnType<typeof practiceStats>
export function Progress({stats, example, done}:{stats:Stats;example:boolean;done:boolean}) {
  const dialog=useRef<HTMLDialogElement>(null)
  const voice=stats.voice
  return <section className="progress-card">
    <button className="count-button progress" aria-label={`查看本次统计，${example?'示例':'有效语音'} ${voice} 轮`} title="本次统计" onClick={()=>dialog.current?.showModal()}>
      {!done && <span className="ticks" aria-hidden="true">{[0,1,2].map(i=><i key={i} className={voice>i?'on':''}/>)}</span>}
      <span className="progress-value"><strong data-count="voice">{voice}</strong>{voice<3?' / 3 轮':' 轮 · 已达标'}</span>
      {done && <><Icon name="chart" size={16}/><span className="stats-label">本次统计</span></>}
    </button>
    <dialog className="stats-dialog" aria-label="本次练习统计" ref={dialog}>
      <div className="timing-info"><h3>{example ? '示例统计' : '本次练习统计'}</h3><button className="ghost-btn" onClick={()=>dialog.current?.close()}>关闭</button></div>
      <p>有效语音 {voice} 轮。录音成功转写、外教作答并正常播完，才计入语音目标。</p>
      <dl>{(Object.keys(counts) as (keyof typeof counts)[]).map(k=><div key={k}><dt>{counts[k]}</dt><dd data-count={k}>{stats[k]}</dd></div>)}</dl>
      <p>输入方式和处理结果分别统计。文字、快捷句、开场、听写和重播均不计入语音目标。</p>
    </dialog>
  </section>
}

export const demoSteps=['首页','加载外教','连接成功','正在录音','正在理解','正在思考','正在播报','播报完成','静音','网络异常','练习结束']
export const lastStep=demoSteps.length-1

// Local illustrations of interaction states only. Never append these to the
// user's practice, export them as timings, or hand them to a media controller.
export function previewExample(step:number, scenario:ScenarioInfo, teacher:CharacterInfo, interrupted:boolean, dictation:boolean) {
  const turns:ChatTurn[]=[]
  const stats=practiceStats(newPractice())
  if(step>=2) {
    stats.greeting=1
    turns.push({id:'start',turnId:'hello',role:'assistant',teacher:teacher.name,text:scenario.greeting,timestamp:'示例'})
  }
  // Only the labelled offline walkthrough has a prepared conversation.
  // Keep these examples separate from practiceRows, turn events and evidence.
  const interview=scenario.id==='interview'
  if (step>=3 && interview) {
    const pairs=[
      ['I worked on a notes app called Fern.', 'What part of Fern did you work on?'],
      ['I was responsible of onboarding at Fern.', 'What did you change about the sign-up process?'],
    ]
    pairs.forEach(([user,answer],i)=>{
      const turnId='example-'+i
      turns.push({id:turnId+'-u',turnId,role:'user',text:user,timestamp:'示例'},
        {id:turnId+'-a',turnId,role:'assistant',teacher:teacher.name,text:answer,timestamp:'示例'})
    })
    if (dictation) stats.dictation=pairs.length
    else stats.attemptedVoice=stats.voice=pairs.length
  }
  if(step>=4) {
    if(dictation) stats.dictation++
    else stats.attemptedVoice++
  }
  if(step>=5) {
    turns.push({id:'answer',turnId:'sample',role:'user',text:interview?'I simplified sign-up from five steps to three.':scenario.quickPrompts[0],timestamp:'示例'})
  }
  if(step>=6) {
    stats.interrupted=interrupted ? 1 : 0
    if(step>=7 && !interrupted && !dictation) stats.voice++
    turns.push({id:'reply',turnId:'sample',role:'assistant',teacher:teacher.name,
      text:goals[scenario.id]?.reply ?? 'Could you tell me a little more?',timestamp:'示例',interrupted})
  }
  return {turns,stats}
}

export function Walkthrough({step, jump, cut}:{step:number;jump:(step:number)=>void;cut:boolean}) {
  return <div className="walkthrough">
    <button onClick={()=>jump(step-1)}><Icon name="back" size={15}/>上一步</button>
    <span>{step} / {lastStep}　{step===7 && cut ? '打断' : demoSteps[step]}</span>
    <button onClick={()=>jump(step===lastStep ? 0 : step+1)}>{step===lastStep?'返回首页':'下一步'}<Icon name="next" size={15}/></button>
  </div>
}
