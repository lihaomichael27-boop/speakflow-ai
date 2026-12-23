import { reliability, showSettings } from './reliability.js'
import { practice } from './practice.js'
import { learning } from './learning.js'
import fernWav from 'fixtures/fern.wav'
import signupWav from 'fixtures/signup.wav'
import echoWav from 'fixtures/echo.wav'
import {resampleMono, floatToInt16, arrayBufferToBase64} from '../../src/utils/audioPipeline.ts'

function samples(bytes, rate = 48000) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  if(data.getUint16(34,true)!==16 || data.getUint16(22,true)!==1) throw Error('unexpected WAV format')
  const mono = Float32Array.from(new Int16Array(bytes.buffer,bytes.byteOffset+44,(bytes.length-44)/2), x=>x/32768)
  return resampleMono(mono,data.getUint32(24,true),rate)
}
const N=2048
function frames(source) {
  const out=[]
  for(let i=0;i<source.length;i+=N){
    const data = new Float32Array(N)
    data.set(source.subarray(i,i+N))
    out.push(data)
  }
  return out
}
const fern=frames(samples(fernWav)), signup=frames(samples(signupWav))
// Optional meSpeak en-us, 165 wpm, "Thank you.". esbuild leaves the require
// inside try/catch unresolved if an older fixture set omits this file.
let thankYou
try { thankYou=require('fixtures/thankyou.wav') } catch { /* P0 fixture set */ }
if(thankYou) thankYou=frames(samples(thankYou))
// Optional meSpeak recordings of the original and corrected interview phrase.
// ASR, including all variants in learning.js, is always injected by the mock.
let original,corrected
try { original=require('fixtures/original.wav') } catch { /* P1 fixture set */ }
try { corrected=require('fixtures/corrected.wav') } catch { /* P1 fixture set */ }
if(original) original=frames(samples(original))
if(corrected) corrected=frames(samples(corrected))
const quiet = n => Array(n).fill(new Float32Array(N))
const pcmBase64 = arrayBufferToBase64(floatToInt16(samples(echoWav,24000).subarray(0,6000)).buffer)
function feed(callback, input) {
  if(!callback) throw Error('模拟 WebAudio 回调不存在')
  const output = new Float32Array(N)
  for(const data of input) callback({inputBuffer:{getChannelData:()=>data},outputBuffer:{getChannelData:()=>output}})
}
// Compare the entire voiced region to the exact expected 12 kHz PCM. Leading
// and trailing silence are allowed to differ between manual and automatic VAD.
function hasFullRecording(packet, source) {
  const bytes=Uint8Array.from(atob(packet.wavBase64), c=>c.charCodeAt(0))
  const header=new DataView(bytes.buffer)
  if(header.getUint32(24,true)!==12000 || header.getUint16(34,true)!==16 ||
      header.getUint16(22,true)!==1 || header.getUint32(40,true)!==bytes.length-44) return false
  const pcm=new Int16Array(bytes.buffer,44)
  const expected=Int16Array.from(source.flatMap(frame=>Array.from(floatToInt16(resampleMono(frame,48000,12000)))))
  const first=expected.findIndex(x=>Math.abs(x)>100)
  const last=expected.findLastIndex(x=>Math.abs(x)>100)
  const start=pcm.findIndex(x=>Math.abs(x)>100)
  if(first<0 || start<0 || start+last-first>=pcm.length) return false
  for(let i=first;i<=last;i++) if(pcm[start+i-first]!==expected[i]) return false
  return true
}

export function install(b) {
  const byId = id=>document.getElementById(id)
  const runButton=byId('run'), result=byId('result'), report=byId('report')
  const selector=s=>document.querySelector('#root '+s)
  const all=s=>Array.from(document.querySelectorAll('#root '+s))
  const messages=type=>b.sent.filter(packet=>packet.type===type)
  const last=type=>messages(type).at(-1)
  const text=()=>byId('root').textContent
  const stage=name=>selector('.live-state-badge.'+name)
  const sleep=ms=>new Promise(r=>setTimeout(r,ms))
  const settle=()=>sleep(24)
  let total=0, failed=[], stageName='', running=false
  function log(s) {report.textContent+=s+'\n'}
  function check(condition, label) {
    total++
    if(!condition) {
      const message=stageName+' · '+label
      failed.push(message)
      log('✗ '+message)
    }
  }
  async function until(fn,label) {
    const start=performance.now()
    while(!fn()) {
      if(performance.now()-start > 6000) throw Error('等待超时 '+label+' (状态 '+selector('.live-state-badge')?.textContent+')')
      await sleep(12)
    }
  }
  async function click(target) {
    const read=()=>typeof target==='function'?target():selector(target)
    await until(()=>read()&&!read().disabled, String(target))
    if(read().closest('.settings-content')) await showSettings(selector)
    read().click()
    await settle()
  }
  function step(name) {
    stageName=name
    result.textContent='进行中 · '+name
  }
  function finishStep() {
    if(!failed.some(x=>x.startsWith(stageName+' · '))) log('✓ '+stageName)
  }
  let scene='interview', teacher='clara', session='', labelId=0
  const teacherName=id=>b.config.characters.find(x=>x.id===id).name
  const tagged=label=>all('.bubble').find(el=>el.querySelector('p')?.textContent===label)
  function context(packet) {
    check(!!packet.sessionId && packet.sessionId===session, packet.type+' 会话 ID 不匹配')
    check(packet.scenarioId===scene && packet.teacherId===teacher, packet.type+' 场景或老师不匹配 ('+packet.scenarioId+', '+packet.teacherId+')')
    if(packet.type!=='configure') check(!!packet.turnId,packet.type+' 缺少 turnId')
    else check(packet.isMale===(teacher==='kian'), 'configure 性别错误')
  }
  const emit = b.emit
  const sendState=(packet,state)=>emit(packet,{type:'status',state})
  const subtitle=(packet,label,role='assistant')=>emit(packet,{type:'transcript',role,text:label})
  const mockMetrics={type:'metrics',asrMs:137,llmFirstTokenMs:211,llmFirstSentenceMs:271,
    ttsFirstChunkMs:389,totalServerMs:821,llmModel:'qwen3.8-flash',ttsEngine:'cosyvoice-v3-flash',fallback:true,
    preferredModels:{asr:'qwen3-asr-flash',llm:'deepseek-v4.1-flash',tts:'cosyvoice-v3-flash'},
    attemptedModels:{asr:['qwen3-asr-flash'],llm:['deepseek-v4.1-flash','qwen-plus','qwen3.8-flash'],tts:['cosyvoice-v3-flash']},
    succeededModels:{asr:'qwen3-asr-flash',llm:'qwen3.8-flash',tts:'cosyvoice-v3-flash'}}
  let fallbackTurn, modelDisplay
  const metricText=()=>all('.metric-box').map(el=>el.textContent).join(' ')
  const openTech=async()=>{
    await click('.tech-toggle')
    await until(()=>selector('dialog.timing-dialog[open] .metric-box'),'技术详情')
    return selector('dialog.timing-dialog[open]')
  }
  const closeTech=()=>click(()=>all('dialog.timing-dialog[open] button').find(el=>el.textContent==='关闭'))
  async function play(packet,label,cues) {
    const before=b.sdkFrames, ends=b.endFrames, acks=messages('playback_end').length
    sendState(packet,'speaking')
    emit(packet,{type:'audio',pcmBase64})
    subtitle(packet,label)
    emit(packet,{type:'turn_end',cues})
    await settle()
    check(b.sdkFrames===before+1 && b.endFrames===ends+1, '未收到精确一组 PCM 和结束帧')
    check(!!stage('speaking') && !!tagged(label),'缺少播放状态或字幕')
    check(messages('playback_end').length===acks,'turn_end 时过早确认播放')
  }
  async function idle(packet) {
    const acks=messages('playback_end').length
    b.controller.onConversationState('idle')
    await settle()
    check(!!stage('idle') && messages('playback_end').length===acks+1 &&
      last('playback_end')?.turnId===packet.turnId && last('playback_end')?.sessionId===packet.sessionId,
      'SDK idle 后未确认对应轮次')
  }
  async function greeting(previous) {
    await until(()=>last('greet') && last('greet')!==previous,'新开场')
    const packet=last('greet')
    const old=session
    session=packet.sessionId
    check(!!session && session!==old,'未切换会话')
    context(last('configure'))
    context(packet)
    check(b.loaded===teacher && b.tracks===1,'当前形象或监听器错误')
    return packet
  }
  let checkedPresentation=false, checkedCaptionClock=false
  const translations=b.translations
  const captionZh=()=>selector('.cue .zh')?.textContent
  const fixtureGreeting='Hi, welcome to the interview. Could you tell me about a recent project and your role in it?'
  async function finishGreeting(packet) {
    // Identical to an offline sample. Only the mocked HTTP result may appear.
    const long=checkedPresentation && !checkedCaptionClock
    const clauses=[
      'First we interviewed new users to learn why signing up took too long.',
      'Next we combined the two forms so people could enter their details in one place.',
      'Finally we tested the shorter process with a second group of customers.'
    ]
    const label=long?clauses.join(' '):checkedPresentation?'[GREET-'+(++labelId)+']':fixtureGreeting
    const cues=long?clauses.map((s,i)=>({end:label.indexOf(s)+s.length,endMs:[4700,10200,14900][i]})):undefined
    if(long)b.audioTime=0
    await play(packet,label,cues)
    if(long){
      const en=()=>selector('.cue .en')?.textContent
      const requests=translations.length, views=b.views, acks=messages('playback_end').length
      check(en()===clauses[0] && tagged(label),'长字幕首段或侧栏全文错误')
      b.audioTime=4.69
      await sleep(180)
      check(en()===clauses[0],'在实际句末前切换字幕')
      b.audioTime=4.70
      await until(()=>en()===clauses[1],'读取 SDK 时钟切换第二段')
      await click('.readall')
      check(en()===clauses[1] && tagged(label)?.innerText.includes(label),'展开全文重置进度或丢失正文')
      await click('#logpane .closeLog')
      b.audioTime=10.21
      await until(()=>en()===clauses[2],'读取最后一段')
      check(b.views===views && translations.length===requests && messages('playback_end').length===acks,
        '翻页导致视图重建、多余翻译或提前确认播放')
      b.audioTime=0
      checkedCaptionClock=true
    }
    if(!checkedPresentation){
      const host=selector('.avatar-stage-host')
      const snapshot=()=>JSON.stringify([b.loads,b.grants,b.views,b.sockets,b.stops,b.sent.length])
      const before=snapshot()
      check(!!host && selector('#logpane[inert]') && selector('.langbtn[aria-checked="false"]'),'应默认沉浸练习且关闭中文')
      await click('.histCtl')
      check(!!selector('#logpane:not([inert]) .historyList') && tagged(label)?.innerText.includes(label),'展开记录后未显示本轮原文')
      check(translations.length===0,'关闭双语时打开记录不应请求翻译')
      b.translationMode='hold'
      await click('#logpane .localT')
      check(!!selector('.localT[aria-expanded="true"]') && !selector('.cue .zh'),'单句查看污染主字幕')
      await until(()=>translations[0]?.release,'单条翻译请求')
      const first=translations[0]
      check(first.payload.text===label && tagged(label)?.querySelector('.zh')?.textContent.includes('翻译中'),
        '单条翻译原文或等待状态错误')
      await click('#logpane .transSwitch')
      check(translations.length===1 && !first.signal?.aborted && captionZh()?.includes('翻译中'),
        '单句切换全局时未复用进行中的请求')
      b.translationMode='ready'
      first.release()
      await until(()=>captionZh()===first.translation,'首条翻译返回')
      check(!!selector('.langbtn[aria-checked="true"]') && tagged(label)?.querySelector('.zh')?.textContent===first.translation,
        '主字幕和记录未共享实际接口结果或串入示例译文')
      await click('.langbtn')
      check(!!selector('.transSwitch[aria-checked="false"]') && !selector('.cue .zh') && !selector('#logpane .line .zh'),'关闭双语后仍显示译文')
      await click('#logpane .localT')
      check(tagged(label)?.querySelector('.zh')?.textContent===first.translation && !captionZh() &&
        translations.length===1,'再次查看单句未复用练习内缓存')
      await click('#logpane .localT')
      await click('#logpane .closeLog')
      check(selector('.avatar-stage-host')===host && !!selector('#logpane[inert]') &&
        !!stage('speaking') && snapshot()===before,'展示切换重建画布、请求新流或影响播放')
      checkedPresentation=true
    }
    await idle(packet)
    if(long)check(selector('.cue .en')?.textContent===clauses[2],'SDK 归零后字幕退回开头')
    return label
  }
  async function input(source=fern, manual=false, partial=false) {
    const count=messages('user_audio').length
    if(manual) await click('.active-mic-controls .mic-trigger-btn')
    const callback=b.processor?.onaudioprocess
    feed(callback,quiet(10))
    feed(callback,source.slice(0,26))
    await settle()
    check(!!stage('listening'),'真实录音器未进入收音')
    if(partial) return
    feed(callback,source.slice(26))
    if(manual) await click('.active-mic-controls .mic-trigger-btn')
    else feed(callback,quiet(50))
    await until(()=>messages('user_audio').length>count,'WAV 提交')
    await settle()
    const packet=last('user_audio')
    context(packet)
    check(messages('user_audio').length===count+1,'一次录音提交多次')
    check(hasFullRecording(packet,source),'WAV 与完整原始语音不匹配')
    sendState(packet,'transcribing')
    await settle()
    check(!!stage('transcribing'),'未进入识别状态')
    return packet
  }
  async function think(packet) {
    subtitle(packet,'[ASR-'+(++labelId)+']','user')
    sendState(packet,'thinking')
    await settle()
    check(!!stage('thinking'),'未进入思考状态')
  }
  // Hold one translation across the SDK idle callback and the next recording.
  // Fail the next translation and recover with a single explicit retry.
  async function checkTranslation(label,manual) {
    if(!manual){
      check(translations.length===1,'关闭翻译后新一轮产生额外翻译请求')
      b.translationMode='hold'
      await click('.langbtn')
      await until(()=>translations[1]?.release,'延迟翻译开始')
      check(translations.length===2 && translations[1].payload.text===label &&
        captionZh()?.includes('翻译中') && !!stage('speaking'),'未优先翻译当前回答或播放受阻')
      return
    }
    const stale=translations[1]
    stale.release()
    await until(()=>selector('.cue .translation-retry'),'失败后的单条重试入口')
    check(stale.signal?.aborted && !captionZh()?.includes(stale.translation),'上一轮译文迟到后污染了新字幕')
    check(translations.length===3 && translations[2].payload.text===label && !!stage('speaking') &&
      selector('.cue .en')?.textContent===label && !text().includes('PRIVATE_FIXTURE_DETAIL'),
      '翻译失败影响英文播放、自动重试或泄露上游错误')
    b.translationMode='ready'
    await click('.cue .translation-retry')
    await until(()=>translations[3] && captionZh()===translations[3].translation,'翻译重试成功')
    check(translations.length===4 && translations[3].payload.text===label && !!stage('speaking'),
      '重试发起多次、翻错原文或中断播放')
    await click('.langbtn')
  }
  async function metricsTest(manual) {
    step('signup 双句 · '+(manual?'手动录音与缺测指标':'自由开口与先到指标'))
    if(manual) await click(()=>all('.seg-group button')[1])
    const packet=await input(signup,manual)
    if(!manual) fallbackTurn=packet.turnId
    await think(packet)
    if(manual){
      check(translations.length===2 && !captionZh(),'翻译等待阻塞新发言或误翻用户转写')
      b.translationMode='fail'
    }
    const label='[METRIC-'+(++labelId)+']'
    emit(packet,manual?{type:'metrics',asrMs:null,ttsFirstChunkMs:null}:mockMetrics)
    await settle()
    await openTech()
    const panel=metricText()
    if(manual) {
      check((panel.match(/—/g)||[]).length>=4 && !/undefined|null|NaN|137\s*ms|821\s*ms/.test(panel),
        '缺失指标展示错误 '+panel)
    } else {
      check([137,271,389,821].every(n=>panel.includes(String(n))), '早到指标未显示 '+panel)
    }
    await closeTech()
    await play(packet,label)
    await checkTranslation(label,manual)
    await idle(packet)
    const tag=tagged(label)?.querySelector('.turn-metrics-tag')?.textContent || ''
    if(!manual) check([137,271,389,821].some(n=>tag.includes(String(n))), '先到指标未绑定助手气泡 '+tag)
    else check(!/undefined|null|NaN|137\s*ms|821\s*ms/.test(tag),'空值或旧指标污染气泡 '+tag)
    const before=b.sent.length, history=selector('.chat-messages').textContent
    await click('.scenario-item.active')
    await click('.char-btn.active')
    check(b.sent.length===before && selector('.chat-messages').textContent===history,'重复点击清空历史或重发请求')
    if(manual) await click(()=>all('.seg-group button')[0])
    finishStep()
  }
  async function supplement(phase) {
    step('补充发言 · '+phase)
    const old=await input(fern)
    const count=messages('user_audio').length, cancels=messages('interrupt').length
    const label='[PRIOR-'+(++labelId)+']'
    if(phase==='thinking') {
      subtitle(old,label,'user')
      sendState(old,'thinking')
      await settle()
    }
    const cb=b.processor.onaudioprocess
    feed(cb,[...quiet(10),...signup,...quiet(50)])
    await settle()
    if(phase!=='thinking') {
      check(messages('user_audio').length===count && messages('interrupt').length===cancels,
        '未等上一段转写完成就丢弃或并发提交')
      if(phase==='failure') emit(old,{type:'error',reason:'permission',message:'Fixture error'})
      else subtitle(old,label,'user')
      await settle()
    }
    const next=last('user_audio')
    context(next)
    check(next.turnId!==old.turnId && messages('user_audio').length===count+1,'新录音未单独提交一次')
    check(hasFullRecording(next,signup),'补充语音缺失')
    if(phase!=='failure') {
      check(messages('interrupt').length===cancels+1 && last('interrupt').turnId===old.turnId,'旧回复未被取消')
      check(!!tagged(label),'第一段转写丢失')
    }
    const frames=b.sdkFrames
    subtitle(old,'[OLD-ANSWER]')
    emit(old,{type:'audio',pcmBase64})
    emit(old,{type:'turn_end'})
    await think(next)
    check(b.sdkFrames===frames && !tagged('[OLD-ANSWER]'),'旧回复混入')
    await play(next,'[NEW-ANSWER-'+labelId+']')
    await idle(next)
    finishStep()
  }
  async function replayFailure() {
    step('首包后失败、手动重播、逐轮统计')
    const packet=await input()
    await think(packet)
    const label='[UNFINISHED]', acks=messages('playback_end').length, stops=b.stops
    emit(packet,{type:'audio',pcmBase64})
    subtitle(packet,label)
    await settle()
    emit(packet,{type:'error',message:'Fixture failure',reason:'network',caption:label,canReplay:true,completeCaption:true})
    await settle()
    check(b.stops>stops && !!stage('idle') && messages('playback_end').length===acks && !last('replay'),'半句失败后误报成功或自动重播')
    check(tagged(label)?.textContent.includes('语音未播完'),'字幕提示缺失')
    await click('.histCtl')
    await click(()=>tagged(label)?.querySelector('.interrupted-tag button'))
    await click('#logpane .closeLog')
    const replay=last('replay')
    context(replay)
    check(replay.sourceTurnId===packet.turnId && replay.turnId!==packet.turnId && !replay.wavBase64,'重播关联错误')
    await play(replay,'[REPLAY]')
    await idle(replay)
    const dialog=await openTech()
    const rows=Array.from(dialog?.querySelectorAll('tbody tr')||[])
    check(rows.at(-2)?.textContent.includes('失败') && rows.at(-1)?.textContent.includes('重播') &&
      rows.at(-1)?.textContent.includes('已播完'),'逐轮记录覆盖了失败或重播')
    check(dialog?.textContent.includes('录音失败 2 轮') && dialog?.textContent.includes('正常录音 5 轮'),'统计混入中断、失败、重播或开场')
    // Inspect the existing voice row here, then report its P0-C assertions separately.
    const row=rows.find(item=>item.title===fallbackTurn)
    const details=row?.querySelector('details')
    const summary=details?.querySelector('summary')
    summary?.click()
    await settle()
    const stages=Array.from(details?.querySelectorAll('div')||[])
    const reply=stages.find(el=>el.querySelector('strong')?.textContent==='回复')
    modelDisplay={
      open:details?.open, summary:summary?.textContent, fallback:row?.cells[8]?.textContent,
      reply:Array.from(reply?.querySelectorAll('small')||[],el=>el.textContent.replace(/\s+/g,' ')),
      successes:stages.map(el=>el.querySelector('small:last-child')?.textContent.replace(/\s+/g,' ')),
    }
    await closeTech()
    finishStep()
  }
  async function switchAt(phase,kind,next) {
    step((kind==='teacher'?'老师':'场景')+'切换 · '+phase+' → '+next)
    const oldGreeting=last('greet')
    const previousTeacher=teacher
    const assistant=all('.bubble-row.assistant .bubble p').at(-1)?.textContent
    const oldInput=await input(fern,false,phase==='listening')
    if(['thinking','speaking'].includes(phase)) await think(oldInput)
    if(phase==='speaking') await play(oldInput,'[BEFORE-SWITCH-'+(++labelId)+']')
    check(!!stage(phase),'切换前状态不匹配')
    const old=oldInput||oldGreeting, oldCallback=b.processor.onaudioprocess
    const before=messages('user_audio').length, interrupts=messages('interrupt').length
    const stops=b.stops, oldController=b.controller
    if(kind==='teacher') {
      teacher=next
      await click(()=>all('.char-btn').find(el=>el.querySelector('strong')?.textContent===teacherName(next)))
      await until(()=>b.loaded===next,'重新加载老师')
      check(b.tracks===0,'切换老师后旧麦克风仍在采集')
      await click('.start-session-btn')
      check(tagged(assistant)?.querySelector('.bubble-meta')?.textContent.includes(teacherName(previousTeacher)),
        '历史老师姓名被覆盖或历史丢失')
    } else {
      scene=next
      await click(()=>all('.scenario-item')[b.config.scenarios.findIndex(x=>x.id===next)])
      check(!tagged(assistant),'切场景后残留旧字幕')
    }
    const greetingPacket=await greeting(oldGreeting)
    if(oldInput) check(messages('interrupt').length===interrupts+1 &&
      last('interrupt').turnId===oldInput.turnId && last('interrupt').sessionId===oldInput.sessionId,
      '未精确取消旧任务')
    if(phase==='speaking') check(b.stops>stops,'播放时切换未停 SDK')
    const framesBefore=b.sdkFrames, endsBefore=b.endFrames, count=b.sent.length
    await openTech()
    const beforeMetrics=metricText(), beforeStage=selector('.live-state-badge').textContent
    // Replay an obsolete Web Audio callback and cross session/turn boundaries.
    feed(oldCallback,[...fern,...quiet(50)])
    for(const stale of [old, {...greetingPacket,sessionId:old.sessionId}, {...greetingPacket,turnId:old.turnId}]) {
      sendState(stale,'transcribing')
      subtitle(stale,'[STALE-ASR]','user')
      subtitle(stale,'[STALE-SUBTITLE]')
      emit(stale,{...mockMetrics,totalServerMs:90001})
      emit(stale,{type:'audio',pcmBase64})
      emit(stale,{type:'turn_end'})
      emit(stale,{type:'error',message:'[STALE-ERROR]'})
    }
    if(kind==='teacher') oldController.onConversationState('playing')
    await settle()
    check(!text().includes('STALE-') && beforeMetrics===metricText() &&
      beforeStage===selector('.live-state-badge').textContent,'旧字幕、错误、状态或指标串入新会话')
    await closeTech()
    check(messages('user_audio').length===before && b.sent.length===count,'旧录音器迟到提交或发送控制包')
    check(b.sdkFrames===framesBefore && b.endFrames===endsBefore,'旧音频被送入 SDK')
    const label=await finishGreeting(greetingPacket)
    check(tagged(label)?.querySelector('.bubble-meta')?.textContent.includes(teacherName(teacher)),
      '新字幕未绑定当前老师')
    finishStep()
  }
  async function run() {
    if(running) return
    running=true
    runButton.disabled=true
    try {
      step('面试 · Clara · 启动')
      await click('.start-session-btn')
      await finishGreeting(await greeting())
      finishStep()
      await metricsTest(false)
      await metricsTest(true)
      for(const phase of ['transcribing','thinking','failure']) await supplement(phase)
      await replayFailure()
      const phases=['listening','transcribing','thinking','speaking']
      for(const [i,scene] of ['daily_talk','biz_pitch','interview','daily_talk'].entries())
        await switchAt(phases[i],'scene',scene)
      for(const [i,person] of ['kian','halima','clara','kian'].entries())
        await switchAt(phases[i],'teacher',person)
      step('切换后再次录音与静音')
      const packet=await input()
      await think(packet)
      await play(packet,'[END-FIXTURE]')
      await idle(packet)
      await click('.active-mic-controls .mic-trigger-btn')
      check(b.tracks===0 && b.maxTracks===1,'模拟麦克风重复开启或未释放')
      check(translations.length===4,'关闭翻译后录音、重播或切换会话仍发起翻译')
      check(b.errors.length===0,'页面异常 '+b.errors.join(' · '))
      await showSettings(selector)
      const controls=all('.scenario-item, #root .char-btn, #root .active-mic-controls button, #root .tech-toggle')
      check(controls.length>=9 && controls.every(node=>{
        const rect=node.getBoundingClientRect()
        return rect.width>0 && rect.left>=0 && rect.right<=innerWidth
      }), '场景、老师、麦克风或统计按钮超出窗口')
      await click('.settings-sheet[open] .sheetHead button')
      finishStep()
    } catch(e) {
      check(false,e.message)
      log(e.stack || String(e))
    }
    log('P0-B · '+(total-failed.length)+' / '+total)
    const prior=total, initialFailures=failed.length
    step('P0-C · 逐轮模型降级明细')
    check(modelDisplay?.open && modelDisplay.fallback==='是','未展开降级轮次或降级标记错误')
    check(modelDisplay?.summary==='qwen3.8-flash','摘要未显示实际返回回复的模型')
    check(modelDisplay?.reply[0]==='首选 deepseek-v4.1-flash','首选模型被降级结果覆盖')
    check(modelDisplay?.reply[1]==='尝试 deepseek-v4.1-flash → qwen-plus → qwen3.8-flash','尝试顺序或失败候选缺失')
    check(modelDisplay?.successes.join('|')==='成功 qwen3-asr-flash|成功 qwen3.8-flash|成功 cosyvoice-v3-flash',
      '失败模型混入成功记录或成功模型归属错误')
    finishStep()
    await reliability({check,step,finishStep,feed,quiet,fern,pcmBase64,hasFullRecording})
    log('P0-C · '+(total-prior-failed.length+initialFailures)+' / '+(total-prior))
    const priorP1=total, failuresP1=failed.length
    log(thankYou?'Thank you. · 合成短句 WAV，注入转写':'Thank you. · 复用 Fern WAV，注入短句转写')
    const helpers={check,step,finishStep,feed,quiet,fern,thankYou:thankYou || fern,pcmBase64,hasFullRecording}
    await practice(helpers)
    log('P1 · '+(total-priorP1-failed.length+failuresP1)+' / '+(total-priorP1))
    const priorP2=total, failuresP2=failed.length
    log(original && corrected?'表达复练 · 原句与改进句合成 WAV，注入转写':'表达复练 · 复用已有合成 WAV，注入转写')
    await learning({...helpers,original:original || fern,corrected:corrected || signup})
    log('P2 · '+(total-priorP2-failed.length+failuresP2)+' / '+(total-priorP2))
    result.dataset.state=failed.length?'fail':'pass'
    result.textContent=(failed.length?'失败 '+failed.length+' 项':'通过')+' · '+(total-failed.length)+' / '+total
    log('会话 '+new Set(messages('configure').map(p=>p.sessionId)).size+
      '　录音 '+messages('user_audio').length+'　取消 '+messages('interrupt').length+
      '　播放确认 '+messages('playback_end').length+'　剩余模拟麦克风 '+b.tracks)
    document.title=(failed.length?'FAIL':'PASS')+' · P3 模拟测试'
    runButton.textContent='刷新重试'
    runButton.onclick=()=>location.reload()
    runButton.disabled=false
  }
  runButton.onclick=run
  if(new URLSearchParams(location.search).get('auto')==='1') setTimeout(run,0)
}
