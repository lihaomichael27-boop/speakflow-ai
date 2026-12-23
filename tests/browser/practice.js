// P1: use the same SDK-free build as P0. All actions go through DOM controls,
// scripted WebAudio frames, SpeechRecognition and the mocked socket protocol.
import {createSandbox, wait, settle} from './reliability.js'

const start='.start-session-btn', end='.end-session-btn', restart='.restart-session-btn'
const mic='.active-mic-controls .mic-trigger-btn'
const mode=n=>'.seg-group button:nth-child('+n+')'
const stage=name=>'.live-state-badge.'+name

export function createPracticeTest({check,step,finishStep,feed,quiet,fern,pcmBase64,hasFullRecording}, suite) {
  return async function test(label, body, fault='practice') {
    step(suite+' · '+label)
    const {frame,q,click}=createSandbox(fault)
    try {
      await wait(()=>q(start) && !q(start).disabled,'练习首页')
      const win=frame.contentWindow, b=win.__isolated, root=win.document.getElementById('root')
      const packets=type=>b.sent.filter(p=>p.type===type)
      const last=type=>packets(type).at(-1)
      const utter=(source=fern)=>feed(b.processor?.onaudioprocess,[...quiet(10),...source,...quiet(50)])
      const record=async (source=fern)=>{
        const n=packets('user_audio').length
        utter(source)
        await wait(()=>packets('user_audio').length>n,'新录音提交')
        const packet=last('user_audio')
        check(packets('user_audio').length===n+1 && hasFullRecording(packet,source),'录音有缺失或重复发送')
        return packet
      }
      const caption=(packet,role,text)=>b.emit(packet,{type:'transcript',role,text})
      const pcm=packet=>b.emit(packet,{type:'audio',pcmBase64})
      const terminal=packet=>b.emit(packet,{type:'turn_end'})
      const idle=()=>b.controller.onConversationState('idle')
      const reply=async (packet,label)=>{
        caption(packet,'assistant',label)
        pcm(packet)
        terminal(packet)
        await settle()
        check(!!q(stage('speaking')) && last('playback_end')?.turnId!==packet.turnId,'语音尚未播完就确认')
        idle()
        await settle()
        check(last('playback_end')?.turnId===packet.turnId && !!q(stage('idle')),'回复未正常播放')
      }
      const begin=async (label='[WELCOME]')=>{
        const prior=last('greet')
        await click(q(restart)?restart:start)
        await wait(()=>last('greet') && last('greet')!==prior,'一次点击后自动开场')
        const packet=last('greet')
        check(packet.sessionId!==prior?.sessionId && packet.sessionId===last('configure')?.sessionId,
          '新练习未分配独立会话')
        await reply(packet,label)
        return packet
      }
      const released=()=>{
        check(!b.tracks && !b.contexts && (!b.dictation || b.dictation.aborted),'麦克风、音频上下文或听写未释放')
        check(!b.activeViews && !b.activeSockets && b.views===b.closedControllers,'数字人或 WebSocket 未释放')
        check(!b.pendingDeadlines().length,'仍有活动的任务计时器 '+b.pendingDeadlines().join(','))
        check(!q('[data-error]') && !q('.active-mic-controls') && !!q(restart) && !q(restart).disabled,
          '练习结束后无法重新开始')
      }
      const finish=async ()=>{
        await click(end)
        await wait(()=>q(restart) && !q(restart).disabled,'结束后重新开始入口')
        released()
      }
      const counts=expected=>{
        for(const [key,value] of Object.entries(expected)){
          const actual=q('[data-count="'+key+'"]')?.textContent.trim()
          check(actual===String(value),key+' 应为 '+value+'，实际为 '+actual)
        }
      }
      await body({win,b,root,q,click,packets,last,utter,record,caption,pcm,terminal,idle,reply,begin,released,finish,counts})
      check(b.maxTracks<=1 && b.maxContexts<=1 && b.maxSockets<=1 && b.maxViews<=1,'存在同时占用的多套资源')
      check(!b.errors.length && !b.leaked,'意外异常或敏感信息泄漏')
    } catch(error) {
      check(false,error.message)
    } finally {
      frame.remove()
      finishStep()
    }
  }
}

export async function practice(deps) {
  const {check,feed,quiet,fern,thankYou,pcmBase64,hasFullRecording}=deps
  const test=createPracticeTest(deps,'P1')

  await test('连续三次开始与结束 · 播报、录音、等待回复',async ({
    b,q,click,root,packets,last,record,caption,pcm,terminal,begin,finish,released,counts
  })=>{
    const sessions=new Set()
    const stale=[]
    await click('.scenario-item:nth-child(2)')
    await click('.char-btn:nth-child(4)')
    check(!b.tokenReads && !b.loads && !b.views && !b.grants && !b.sockets,'首页配置触发了连接或授权')
    for(const [index,phase] of ['speaking','listening','thinking'].entries()){
      const label='[ROUND-'+index+']'
      const greeting=await begin(label)
      if(!index) check(greeting.scenarioId==='daily_talk' && greeting.teacherId==='julian' && b.loaded==='julian',
        '未应用用户在首页选择的场景和老师')
      sessions.add(greeting.sessionId)
      check(sessions.size===index+1 && b.starts===index+1 && b.sockets===index+1 && b.tokenReads===index+1,
        '重入复用了会话或重复启动')
      check(b.activeViews===1 && b.activeSockets===1 && b.tracks===1,'新会话未实际工作')
      counts({voice:0,greeting:1})
      const oldMic=b.processor.onaudioprocess
      let pending
      if(phase==='listening') feed(oldMic,[...quiet(10),...fern.slice(0,28)])
      else {
        pending=await record()
        caption(pending,'user','[ANSWER-'+index+']')
        b.emit(pending,{type:'status',state:'thinking'})
        if(phase==='speaking'){
          caption(pending,'assistant','[REPLY-'+index+']')
          pcm(pending)
          terminal(pending)
        }
      }
      await wait(()=>q(stage(phase)),'结束前 '+phase)
      const message=b.socket.onmessage.bind(b.socket)
      const controller=b.controller
      const old=pending || greeting
      const late=(target=old)=>{
        const {turnId,sessionId}=target
        const send=packet=>message({data:JSON.stringify({turnId,sessionId,...packet})})
        send({type:'transcript',role:'assistant',text:'[LATE]'})
        send({type:'audio',pcmBase64})
        send({type:'turn_end'})
        controller.onConversationState?.('idle')
        controller.onConnectionState?.('disconnected')
        feed(oldMic,[...fern,...quiet(50)])
      }
      const before=[b.sdkFrames,b.sent.length]
      for(const oldCallback of stale) oldCallback(old)
      await settle()
      check(!root.textContent.includes('[LATE]') && !!q(stage(phase)) &&
        b.sdkFrames===before[0] && b.sent.length===before[1],'旧回调污染新练习')
      const interrupts=packets('interrupt').length, stops=b.stops
      await finish()
      check(b.cleanups===index+1,'SDK 未随本次练习清理')
      await click('.showlog')
      check(q('#logpane:not([inert]) .chat-messages')?.innerText.includes(label) &&
        (!pending || q('.chat-messages').innerText.includes('[ANSWER-'+index+']')),'结束后对话未保留')
      await click('#logpane .closeLog')
      check(packets('interrupt').length===interrupts+Number(!!pending) &&
        (!pending || last('interrupt').turnId===pending.turnId && last('interrupt').sessionId===pending.sessionId),
        '未取消正确的在途请求')
      if(phase==='speaking') check(b.stops>stops && last('playback_end')?.turnId!==pending.turnId,
        '结束播报时未停止数字人或误算正常播放')
      const sent=b.sent.length
      late()
      await settle()
      check(!root.textContent.includes('[LATE]') && b.sdkFrames===before[0] && b.sent.length===sent,
        '练习结束后仍接受旧音频、录音或回复')
      released()
      stale.push(late)
    }
  })

  for(const [fault,label,waiting] of [
    ['assetHang','形象加载',b=>b.blocked==='asset'],
    ['socketHang','业务连接',b=>b.socket?.readyState===0],
    ['micHang','麦克风授权',b=>b.blocked==='mic'],
  ]) await test(label+'中主动结束及迟到回调',async ({b,click,packets,begin,finish,released})=>{
    await click(start)
    await wait(()=>waiting(b),label)
    const oldSocket=b.socket, opened=oldSocket?.onopen?.bind(oldSocket)
    await finish()
    if(fault==='assetHang') check(b.cancelledLoads>0,'未取消加载中的资源')
    b.fault=''
    b.release?.()
    if(fault==='socketHang') opened?.()
    await settle()
    released()
    check(!packets('greet').length && !b.sdkFrames,'连接已取消却启动了开场')
    await begin()
    check(packets('greet').length===1 && b.tracks===1,'取消后不能重新开始')
    await finish()
  },fault)

  await test('浏览器要求手势后恢复音频',async ({b,q,click,packets,last,reply,finish})=>{
    await click(start)
    await wait(()=>b.audioAttempts===1 && q(start) && !q(start).disabled,'手动恢复音频入口')
    check(!b.starts && !b.sockets && !b.grants && !b.sent.length && !q('.mic-trigger-btn.live'),
      '浏览器拒绝自动播放时已开始录音或开场')
    await click(start)
    await wait(()=>last('greet'),'手势恢复后的开场')
    check(b.audioAttempts===2 && b.tokenReads===1 && b.views===1 && b.starts===1 &&
      b.sockets===1 && b.grants===1 && packets('greet').length===1,'恢复音频时重复创建会话')
    await reply(last('greet'),'[READY]')
    await finish()
  },'gesture')

  await test('手动录音 · 空格发送、再次点击、短按与立即发送',async ({
    win,b,q,root,click,packets,last,utter,begin,caption,reply,finish,counts
  })=>{
    await click(mode(2))
    await begin()
    check(!b.grants && !b.tracks && !b.contexts,'选择手动收音后未点击就已采集')
    await click(mic)
    const keyboard=(target,opts={})=>{
      const event=new win.KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:' ',code:'Space',...opts})
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    utter()
    await settle()
    check(!!q(stage('listening')) && !!q('.send-recording-btn') && !last('user_audio'),
      '手动模式遇到停顿误提交或没有发送按钮')
    check(!/停顿.{0,6}(?:自动|发送)|自动发送/.test(root.innerText) &&
      q(stage('listening'))?.getAttribute('aria-label')?.includes('再次点击发送') &&
      q('.send-recording-btn')?.innerText.includes('立即发送') && q('.ctl .helper')?.innerText.includes('空格'),
      '手动录音误提示停顿自动发送')
    await click('.typein')
    const input=q('#logpane:not([inert]) .text-fallback-bar input')
    check(!keyboard(input) && !keyboard(root,{repeat:true}) && !keyboard(root,{isComposing:true}) &&
      !keyboard(root,{ctrlKey:true}) && !last('user_audio'),'输入文字、长按或组合键误触发发送')
    check(keyboard(root),'空格没有拦截页面滚动')
    keyboard(root)
    await settle()
    const packet=last('user_audio')
    check(packets('user_audio').length===1 && hasFullRecording(packet,fern),'空格发送丢失或重复了录音')
    check(!q(stage('listening')) && !q('.send-recording-btn') && !/已录|录音中|0\.0\s*秒/.test(q(mic)?.innerText),
      '空格提交后仍显示录音')
    caption(packet,'user','[MANUAL-1]')
    await reply(packet,'[SPACE]')
    await click(mic)
    check(!!q(stage('listening')) && !!q('.send-recording-btn') && !/太短|未录到/.test(root.innerText),
      '再次点击没有开始新录音')
    utter()
    await click('.send-recording-btn')
    const next=last('user_audio')
    check(packets('user_audio').length===2 && next.turnId!==packet.turnId && hasFullRecording(next,fern),
      '按钮发送时复用了前次录音')
    caption(next,'user','[MANUAL-2]')
    await reply(next,'[BUTTON]')
    await click(mic)
    feed(b.processor.onaudioprocess,quiet(1))
    keyboard(root)
    await settle()
    check(packets('user_audio').length===2 && !!q(stage('idle')) && !q('.send-recording-btn'),
      '手动录音过短，仍提交或录音状态没有复位')
    counts({voice:2,invalid:1})
    await finish()
  })

  await test('主动静音、切换模式与听写结束',async ({
    b,q,click,packets,last,caption,begin,reply,finish,released,counts
  })=>{
    await begin()
    const old=b.processor.onaudioprocess
    await click(mic)
    const grants=b.grants
    for(const n of [2,3,1]){
      await click(mode(n))
      feed(old,[...fern,...quiet(50)])
      await settle()
      check(!b.tracks && !b.contexts && b.grants===grants && !b.dictations &&
        !q('.mic-trigger-btn.live') && !packets('user_audio').length,'静音切换到模式 '+n+' 后私自恢复采集')
    }
    check(/静音|麦克风已关闭|麦克风已关/.test(q('.live-state-badge')?.innerText),'未如实提示麦克风关闭')
    await click(mic)
    check(b.tracks===1 && b.grants===grants+1,'主动恢复麦克风后未重新收音')
    await click(mode(3))
    const dictation=b.dictation
    const speak=transcript=>dictation.onresult?.({resultIndex:0,results:[{isFinal:true,0:{transcript}}]})
    check(!b.tracks && !b.contexts && b.dictations===1 && !!q('.mic-trigger-btn.live'),'听写引擎与录音器重复或未启动')
    speak('Thank you.')
    await settle()
    const text=last('user_text')
    check(text?.dictation && text.text==='Thank you.','听写结果丢失或误作手输文字')
    caption(text,'user',text.text)
    await reply(text,'You are welcome.')
    counts({dictation:1,text:0,voice:0})
    await finish()
    const before=b.sent.length
    speak('[LATE-DICTATION]')
    dictation.onend?.()
    await settle()
    check(dictation.aborted && b.dictations===1 && b.sent.length===before,'已结束的听写重启或继续提交')
    released()
  })

  await test('语音进度 · 开场、三次快捷句、文字、误识别、失败、重播与打断',async ({
    b,q,win,root,click,begin,record,last,packets,caption,pcm,terminal,idle,reply,counts,finish
  })=>{
    await begin()
    counts({voice:0,greeting:1,invalid:0,failed:0,interrupted:0})
    const phrase=b.config.scenarios[0].quickPrompts[0]
    check(!!q('.hints-toggle[aria-haspopup="dialog"]') && !!q('dialog.quick-prompts:not([open]) .qp-list') &&
      !q('.qp-list').getClientRects().length,'练习中未收起灵感句')
    await click('.hints-toggle')
    check(!!q('dialog.quick-prompts[open] .qp-list .qp-chip')?.getClientRects().length,'未展开快捷句')
    for(let i=1;i<=3;i++){
      if(i>1) await click('.hints-toggle')
      await click('dialog.quick-prompts[open] .qp-chip')
      const quick=last('user_text')
      check(!q('dialog.quick-prompts[open]') && quick?.text===phrase && packets('user_text').length===i,'快捷句未收起或未恰好提交一次')
      caption(quick,'user',phrase)
      await reply(quick,'[QUICK-'+i+']')
      counts({quick:i,voice:0,text:0})
    }
    // Identical text distinguishes input provenance from a string comparison.
    await click('.typein')
    const input=q('#logpane:not([inert]) .text-fallback-bar input')
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,'value').set.call(input,phrase)
    input.dispatchEvent(new win.Event('input',{bubbles:true}))
    await click('.text-fallback-bar .doSend')
    const typed=last('user_text')
    check(typed.text===phrase && packets('user_text').length===4,'输入文字未发送')
    caption(typed,'user',typed.text)
    await reply(typed,'[TYPED]')
    counts({quick:3,text:1,voice:0})
    const noise=await record()
    b.emit(noise,{type:'noise_ignored'})
    await settle()
    counts({invalid:1,failed:0,interrupted:0,voice:0})
    const failed=await record()
    caption(failed,'user','[FAILED]')
    caption(failed,'assistant','[PARTIAL]')
    pcm(failed)
    b.emit(failed,{type:'error',reason:'network',caption:'[PARTIAL]',canReplay:true,completeCaption:true})
    await settle()
    counts({failed:1,voice:0,interrupted:0})
    await click('.interrupted-tag button')
    const replay=last('replay')
    check(replay.sourceTurnId===failed.turnId,'重播关联错误')
    await reply(replay,'[REPLAY]')
    counts({replay:1,voice:0,failed:1})
    const cut=await record()
    caption(cut,'user','[CUT]')
    caption(cut,'assistant','[CUT REPLY]')
    pcm(cut)
    terminal(cut)
    await click('.interrupt-btn')
    const frames=b.sdkFrames
    idle()
    caption(cut,'assistant','[OBSOLETE]')
    pcm(cut)
    terminal(cut)
    await settle()
    check(b.sdkFrames===frames && last('interrupt')?.turnId===cut.turnId &&
      !root.textContent.includes('[OBSOLETE]') && last('playback_end')?.turnId!==cut.turnId,
      '打断后继续播报、改写字幕或误确认播放')
    counts({voice:0,text:1,quick:3,greeting:1,invalid:1,failed:1,interrupted:1,replay:1})
    await finish()
    await click('.count-button')
    check(!!q('dialog.stats-dialog[open]'),'结束后不能查看本次练习统计')
    counts({voice:0,attemptedVoice:3,text:1,quick:3,invalid:1,failed:1,interrupted:1})
    await click('.stats-dialog .ghost-btn')
  })

  await test('完整语音轮次 · Thank you.、缺失转写与第 4 轮',async ({
    b,q,root,click,begin,record,last,packets,caption,pcm,terminal,idle,reply,counts,finish
  })=>{
    const hidden=()=>!q('dialog.timing-dialog[open]') &&
      !/Motion Server|FPS|\b(ASR|LLM|TTS|PCM16)\b|语音合成首包|服务端准备|qwen-plus/i.test(root.innerText)
    check(!!q('.tech-toggle') && hidden(),'首页技术详情未默认收起')
    check(!/实时纠音|纠音记录|测试灵感句|点击发送测试纠音/.test(root.innerText),'首页仍有不准确的功能文案')
    await begin()
    check(hidden(),'练习时技术参数默认可见')
    // A successful audio transport alone is insufficient in either case.
    await reply(await record(),'[NO TRANSCRIPT]')
    counts({voice:0})
    const noReply=await record()
    caption(noReply,'user','[NO REPLY]')
    await reply(noReply,'  ')
    counts({voice:0})
    for(let i=1;i<=4;i++){
      const packet=await record(i===1?thankYou:fern)
      const text=i===1?'Thank you.':'[RECORDING '+i+']'
      caption(packet,'user',text)
      b.emit(packet,{type:'status',state:'thinking'})
      await settle()
      check(q('.chat-messages')?.textContent.includes(text) && !!q(stage('thinking')),'短句或语音转写未保留')
      counts({voice:i-1})
      caption(packet,'assistant',i===1?'You are welcome.':'[ANSWER '+i+']')
      b.emit(packet,{type:'metrics',llmModel:'qwen-plus',asrMs:123,totalServerMs:456})
      pcm(packet)
      await settle()
      check(!!q(stage('speaking')) && hidden(),'播报状态错误或默认泄露技术详情')
      counts({voice:i-1})
      // Exercise both legal orderings of the SDK idle and transport end.
      if(i%2) terminal(packet)
      else idle()
      await settle()
      counts({voice:i-1})
      if(i%2) idle()
      else terminal(packet)
      idle()
      terminal(packet)
      await settle()
      check(last('playback_end')?.turnId===packet.turnId &&
        packets('playback_end').filter(p=>p.turnId===packet.turnId).length===1,'播放确认重复或缺失')
      counts({voice:i})
    }
    await click('.tech-toggle')
    const dialog=q('dialog.timing-dialog[open]')
    check(dialog?.innerText.includes('123') && dialog.innerText.includes('456') &&
      dialog.innerText.includes('qwen-plus'),'展开后缺少真实耗时或模型数据')
    check(!!dialog?.querySelector('.local-analytics') && !dialog.textContent.includes('NaN'),
      '无有效回复时，技术详情的首轮统计不应显示 NaN')
    Array.from(dialog?.querySelectorAll('button')||[]).find(el=>el.textContent==='关闭')?.click()
    await settle()
    check(hidden(),'关闭详情后技术参数仍可见')
    await finish()
    counts({voice:4,attemptedVoice:6})
  })
}
