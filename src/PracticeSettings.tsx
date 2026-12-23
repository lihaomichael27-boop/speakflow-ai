import { useRef, type ReactNode } from 'react'
import type { CharacterInfo, ScenarioInfo } from './types'
import { Icon, Portrait, goals } from './Studio'

const engines = ['gemini_vad', 'gemini_manual', 'web_speech'] as const
type Engine = typeof engines[number]
const modes = ['自由开口', '点击说话', '浏览器听写']
const descriptions = [
  '停顿后自动发送，开口可打断外教。',
  '点击录音，再点一次或按空格发送。首次录音时申请权限。',
  '由浏览器识别，按文字输入统计。',
]
const bios: Record<string, Record<string, string>> = {
  interview: { Clara:'用自然的职场英语，说清你的贡献。', Halima:'从一个细节聊起，帮你讲清项目经历。', Kian:'追问你的决策依据、取舍与结果。', Julian:'聊聊你的决策如何帮助客户或业务。' },
  daily_talk: { Clara:'用一句简单的英语加入对话。', Halima:'和朋友一样，聊聊周末的安排。', Kian:'接着一个有趣的细节往下聊。', Julian:'轻松聊聊日常计划和个人喜好。' },
  biz_pitch: { Clara:'把产品优势说得清楚、得体。', Halima:'像买家一样，问你一个实际例子。', Kian:'站在客户角度，追问产品成效的依据。', Julian:'从客户角度聊价值、价格和交付。' },
}
export function profile(scene: ScenarioInfo, person: CharacterInfo) {
  return bios[scene.id]?.[person.name] ?? person.style ?? person.role
}
function sceneIcon(id:string) {
  return <Icon name={id==='interview'?'case':id==='daily_talk'?'coffee':'globe'} size={21}/>
}

interface Props {
  home: boolean
  scene: ScenarioInfo
  teacher: CharacterInfo
  teachers: CharacterInfo[]
  scenes: ScenarioInfo[]
  engine: Engine
  canChange: boolean
  canChangeMode: boolean
  selectTeacher: (t:CharacterInfo)=>void
  selectScene: (s:ScenarioInfo)=>void
  selectMode: (engine:Engine)=>void
  children?: ReactNode
}

export function PracticeSettings({home,scene,teacher,teachers,scenes,engine,canChange,canChangeMode,selectTeacher,selectScene,selectMode,children}:Props) {
  const sheet=useRef<HTMLDialogElement>(null)
  const info=useRef<HTMLDialogElement>(null)
  const task=goals[scene.id] ?? goals.interview
  const goal=<dialog className="intro-sheet" ref={info} aria-label="开场问题与目标">
    <div className="sheetHead"><h2>开场问题与目标</h2>
      <button aria-label="关闭" className="ib" onClick={()=>info.current?.close()}><Icon name="close"/></button></div>
    <p className="greeting" lang="en">{scene.greeting}</p><p>{task.help}</p>
    <h3>{task.title}</h3><ol className="goal-steps">{task.steps.map(h=><li key={h}>{h}</li>)}</ol>
  </dialog>
  const options=<div className="optionGroups">
    <section><h4>选择外教</h4><div className="char-grid people">{teachers.map(ch=>{
      const selected=teacher.id===ch.id
      return <button key={ch.id} className={`char-btn person${selected?' active sel':''}`} title={profile(scene,ch)}
        disabled={!canChange} aria-pressed={selected} onClick={()=>{sheet.current?.close();selectTeacher(ch)}}>
        <span className="head"><Portrait person={ch}/>{selected&&<span className="selected"><Icon name="check" size={13}/></span>}</span>
        <strong className="pname">{ch.name}</strong>
      </button>
    })}</div>{!home&&<p className="teacher-style">{profile(scene,teacher)}</p>}</section>
    <section><h4>说话方式</h4><div className="seg-group modes">
      {engines.map((value,i)=><button key={value} disabled={!canChangeMode} aria-pressed={engine===value}
        className={engine===value?'mode sel active':'mode'} onClick={()=>{sheet.current?.close();selectMode(value)}}>{modes[i]}</button>)}
    </div><small className="setting-note">{descriptions[engines.indexOf(engine)]}</small></section>
  </div>
  const settings=<dialog ref={sheet} className="settings-sheet sidebar-left" aria-label={home?'练习场景':'练习设置'}>
    <div className="sheetHead"><h2>{home?'练习场景':'练习设置'}</h2>
      <button aria-label="关闭" className="ib" onClick={()=>sheet.current?.close()}><Icon name="close"/></button></div>
    <div className="settings-content">
      <div className="scenario-list">
        {scenes.map(s=><button key={s.id} className={`scenario-item${s.id===scene.id?' active':''}`}
          title={s.description} aria-pressed={s.id===scene.id} disabled={!canChange}
          onClick={()=>{sheet.current?.close();selectScene(s)}}>
          <span className="scene-icon">{sceneIcon(s.id)}</span>
          <span><strong>{s.title}</strong><small lang="en">{s.badge}</small></span>
          {s.id===scene.id&&<Icon name="check" size={17}/>}
        </button>)}
      </div>
      {!home&&<><small className="setting-note">切换场景将开始新对话</small>{options}
        <button className="info-link" onClick={()=>info.current?.showModal()}><Icon name="target"/>开场问题与目标</button></>}
    </div>
  </dialog>
  if(home)return <section className="configB" aria-label="练习设置">
    <div className="setpanel">
      <div className="welcome"><h1>今天想练什么？</h1><p>{task.sub}
        <button className="ib" title="开场问题与练习目标" aria-label="开场问题与练习目标" onClick={()=>info.current?.showModal()}><Icon name="info" size={17}/></button>
      </p></div>
      <button className="selectB" aria-haspopup="dialog" onClick={()=>sheet.current?.showModal()}>
        {sceneIcon(scene.id)}<strong>{scene.title}</strong><Icon name="caret"/>
      </button>
      {options}
      {children}
    </div>
    {settings}{goal}
  </section>
  return <>
    <button className="context" aria-label={scene.title+'，切换练习设置'} aria-haspopup="dialog" onClick={()=>sheet.current?.showModal()}>
      <span>{scene.title}</span><b>{scene.id==='daily_talk'?'日常社交':scene.id==='biz_pitch'?'商务合作':'模拟面试'}</b><Icon name="caret" size={15}/>
    </button>
    <button className="settings-toggle ib" title="练习设置" aria-label="练习设置" aria-haspopup="dialog" onClick={()=>sheet.current?.showModal()}><Icon name="settings" size={20}/></button>
    {settings}{goal}
  </>
}
