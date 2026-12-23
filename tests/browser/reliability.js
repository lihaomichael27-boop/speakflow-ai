// Each incident uses a fresh copy of the same bundled React entry. Child HTTP,
// SDK, WebSocket and microphone boundaries are simulated by mock.js. No app
// internals are read. Recover by clicking the actual UI and submitting a WAV.
const incidents = [
  // fault, label, expected problem, phase, optional pending timeout
  ['missing','缺少配置','config','load'],
  ['invalid','配置值非法','config','load'],
  ['configError','配置请求断网','backend','load'],
  ['configHang','配置请求超时','timeout','load',12000],
  ['tokenError','会话签发失败','backend','load'],
  ['tokenQuota','签发令牌时额度不足及恢复','quota','load'],
  ['tokenHang','会话签发超时','timeout','load',12000],
  ['expired','收到过期令牌','token','load'],
  ['initHang','SDK 初始化超时','sdk_init_timeout','load',15000],
  ['assetError','形象资源加载失败','resource','load'],
  ['wrongAvatar','阻止显示与所选 ID 不符的外教','resource','load'],
  ['assetHang','形象资源加载超时','resource','load',60000],
  ['noFrame','始终不渲染首帧','first_frame','load',15000],
  ['startHang','SDK 启动超时','sdk','start',15000],
  ['socketHang','业务连接超时','socket','start',10000],
  ['beforeStart','启动时令牌已过期','token','start'],
  ['socketDrop','录音中业务连接断开','socket','active'],
  ['sdkDrop','播放中数字人断开','sdk','active'],
  ['tokenEvent','SDK 报告令牌失效','token','active'],
  ['quotaEvent','播报时 SDK 报告额度不足及恢复','quota','active'],
  ['tokenTimer','会话令牌到期','token','active','token'],
  ['denied','麦克风权限拒绝','mic','notice'],
  ['micHang','授权超时与迟到许可','mic','notice',30000],
  ['dictationHang','听写启动超时后切回自由开口','mic','dictation',30000],
  ['limit','模型限流','rate_limit','turn'],
  ['timeout','模型返回超时','timeout','turn'],
  ['responseHang','整轮无响应','timeout','turn',45000],
  ['double','连续点击开始与指定默认老师',null,'double'],
]

const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms))
export const settle = ()=>sleep(24)
export async function wait(read, description) {
  const start=performance.now()
  while(!read()){
    if(performance.now()-start>2500) throw Error('等待超时 · '+description)
    await sleep(12)
  }
}

export async function showSettings(q) {
  if(q('dialog.settings-sheet[open]')) return
  const toggle=q('.selectB') || q('.settings-toggle')
  if(!toggle?.getClientRects().length) throw Error('无法打开练习设置')
  toggle.click()
  await wait(()=>q('dialog.settings-sheet[open] .scenario-item')?.getClientRects().length,'展开练习设置')
  await settle()
}

export function createSandbox(fault) {
  const frame=document.createElement('iframe')
  frame.title='陪练交互测试'
  frame.style.cssText='position:fixed;inset:0;width:100vw;height:100vh;z-index:999;border:0'
  const url=new URL(location.href)
  url.search='?incident='+fault
  frame.src=url.href
  document.body.append(frame)
  const q=selector=>frame.contentDocument?.querySelector('#root '+selector)
  const click=async selector=>{
    await wait(()=>q(selector)&&!q(selector).disabled,selector)
    if(q(selector).closest('.settings-content')) await showSettings(q)
    q(selector).click()
    await settle()
  }
  return {frame,q,click}
}

export async function reliability({check,step,finishStep,feed,quiet,fern,pcmBase64,hasFullRecording}) {
  for (const [fault,label,problem,phase,deadline] of incidents) {
    step('P0-C · '+label)
    const {frame,q,click}=createSandbox(fault)
    try {
      await wait(()=>frame.contentWindow.__isolated?.configReads,'自动读取配置')
      const b=frame.contentWindow.__isolated
      const packets=type=>b.sent.filter(p=>p.type===type)
      const last=type=>packets(type).at(-1)
      const active=()=>b.tracks===1 && !!b.processor?.onaudioprocess
      const error=()=>q('[data-error]')
      const greeting=async()=>{
        const packet=last('greet')
        if(!packet) throw Error('未发送开场')
        b.emit(packet,{type:'audio',pcmBase64})
        b.emit(packet,{type:'turn_end'})
        b.controller.onConversationState('idle')
        await settle()
        check(last('playback_end')?.turnId===packet.turnId,'开场未完成 SDK 确认')
      }
      const utter=async()=>{
        const count=packets('user_audio').length
        feed(b.processor?.onaudioprocess,[...quiet(10),...fern,...quiet(50)])
        await wait(()=>packets('user_audio').length>count,'新录音提交')
        const packet=last('user_audio')
        check(packets('user_audio').length===count+1 && hasFullRecording(packet,fern),'新录音不完整或多次发送')
        return packet
      }
      const notice=phase==='notice'||phase==='turn'||phase==='dictation'
      check(b.configReads===1 && b.tokenReads===0 && !b.loads && !b.grants && !b.sockets,
        '首页只应读取一次配置，等待用户开始再取令牌、加载形象、连接或录音')
      const homeFault=['missing','invalid','configError','configHang'].includes(fault)
      if(!homeFault) {
        await wait(()=>q('.start-session-btn')&&!q('.start-session-btn').disabled,'启动按钮')
        const start=q('.start-session-btn')
        start.click()
        if(phase==='double') {
          start.click()
          start.click()
          await wait(()=>b.blocked==='start','挂起的 SDK 连接')
          check(b.starts===1 && b.grants===0 && !b.sockets,'重复点击并发连接')
          b.release()
        }
        await settle()
      }

      let oldMic, oldMessage, oldState, oldSdkError
      if(phase==='active'||phase==='turn'||phase==='double'||phase==='dictation'){
        await wait(()=>active() && last('greet'),'首次开场')
        oldMic=b.processor.onaudioprocess
        if(phase==='dictation'){
          await greeting()
          await click('.seg-group button:nth-child(3)')
          check(!!b.dictation && !b.tracks && !b.contexts,'进入听写后未停止原录音器')
          check(q('.live-state-badge')?.textContent.includes('正在请求麦克风权限') &&
            !q('.mic-trigger-btn.live'),'听写未收到 onstart 就显示就绪')
        }
        if(phase==='active'){
          oldMessage=b.socket.onmessage?.bind(b.socket)
          oldState=b.controller.onConnectionState
          oldSdkError=b.controller.onError
          if(fault==='socketDrop'){
            await greeting()
            feed(oldMic,[...quiet(10),...fern.slice(0,26)])
            await wait(()=>q('.live-state-badge.listening'),'断网前正在收音')
            b.socket.close()
          } else {
            b.emit(last('greet'),{type:'audio',pcmBase64})
            await wait(()=>q('.live-state-badge.speaking'),'异常前正在播放')
            if(fault==='sdkDrop') b.controller.onConnectionState('disconnected')
            if(fault==='tokenEvent'||fault==='quotaEvent') {
              b.controller.onConnectionState('failed')
              b.controller.onError({code:fault==='quotaEvent'?'insufficientBalance':'sessionTokenExpired',message:'PRIVATE_FIXTURE_DETAIL'})
            }
          }
        }
        if(phase==='turn') {
          await greeting()
          const packet=await utter()
          b.emit(packet,{type:'transcript',role:'user',text:'[P0C-INPUT]'})
          b.emit(packet,{type:'status',state:'thinking'})
          await wait(()=>q('.live-state-badge.thinking'),'模型等待状态')
          if(!deadline) b.emit(packet,{type:'error',reason:problem,message:'PRIVATE_FIXTURE_DETAIL'})
        }
      }
      if(deadline) {
        await wait(()=>b.hasDeadline(deadline),'对应的计时器 '+deadline)
        b.fireDeadline(deadline)
      }
      if(phase==='double'){
        check(b.loaded==='kian' && last('greet').teacherId==='kian','未使用配置指定的老师')
        check(b.starts===1 && b.views===1 && b.grants===1 && b.sockets===1 && packets('greet').length===1,
          '开始按钮重复产生服务、权限或开场')
        await greeting()
      } else {
        await wait(()=>error() && q('.retry-btn'),'可操作的错误界面')
        await settle()
        check(error().dataset.error===problem,'异常类型应为 '+problem+'，实际为 '+error().dataset.error)
        check(!!q(notice?'.connection-notice':'.boot-card.error'),'错误显示位置不正确')
        check(b.tracks===0 && b.contexts===0,'出错后仍有麦克风或音频上下文')
        if(phase==='load') check(b.starts===0 && b.grants===0 && b.sockets===0,'启动失败仍请求连接')
        if(fault==='wrongAvatar') check(!b.views && !b.starts && error().textContent.includes('不一致'),
          '加载错误形象时已创建视图，或未明确提醒重新连接')
        if(fault==='missing'||fault==='invalid'){
          check(b.tokenReads===0 && b.tokens===0 && !b.loads,'无效配置仍请求令牌或模型')
          check(error().textContent.includes(fault==='missing'?'SPATIUS_API_KEY':'SERVER_PORT'),'未标出需修复的配置名')
        }
        if(fault==='expired')check(b.tokens===0 && b.loads===0,'过期令牌传入 SDK')
        if(fault==='initHang') {
          check(error().textContent.includes('初始化超时') && !!q('.boot-card.error .ghost-btn'),
            '初始化超时未说明阶段或缺少刷新入口')
          check(b.tokenReads===1 && b.tokens===0 && !b.loads,'初始化超时重复签发或提前加载形象')
        }
        if(problem==='quota') {
          check(error().textContent.includes('Spatius 额度不足') && error().textContent.includes('额度恢复后'),
            '未指明 Spatius 或额度恢复方式')
          check(b.tokenReads===1 && !b.activeSockets && !b.activeViews,'额度不足时重复取令牌或未释放资源')
        }
        if(!notice){
          check(!q('.active-mic-controls') && !q('.start-session-btn') && !q('.stage-loading-mask'),
            '致命错误后仍显示操作区或加载遮罩')
          check(b.activeSockets===0 && b.activeViews===0,'连接或形象资源未释放')
        }
        if(phase==='notice') check(!last('greet'),'麦克风不可用时发送了开场')
        if(phase==='dictation') check(b.dictation.aborted && q('.live-state-badge')?.textContent.includes('练习已暂停'),
          '超时后未停止听写或错误显示仍在监听')
        if(phase==='turn') check(q('.chat-messages')?.textContent.includes('[P0C-INPUT]'),'单轮故障清空了转写')

        const previous=last('greet'), grants=b.grants, tokens=b.tokenReads, reads=b.configReads
        const sent=b.sent.length
        if(fault==='micHang') b.release()
        await settle()
        check(!b.tracks && b.sent.length===sent,'未点击恢复就自动采集、重新请求或迟到授权生效')
        b.fault=''
        await click(phase==='dictation'?'.seg-group button:first-child':'.retry-btn')
        if(fault==='initHang') b.release()
        if(notice){
          await wait(active,'重新授权后开始收音')
          check(b.grants===grants+1 && b.tokenReads===tokens && last('greet')===previous,
            '重试录音时重复连接或自动重播')
        } else {
          if(homeFault) {
            await wait(()=>q('.start-session-btn')&&!q('.start-session-btn').disabled,'配置恢复后的开始按钮')
            if(b.tokenReads || b.sockets || b.grants) throw Error('仅修复配置就自动进入了会话')
            await click('.start-session-btn')
          }
          await wait(()=>active() && last('greet')!==previous,'新会话')
          check(b.configReads===reads+1 && b.tokenReads===tokens+1,'重连未重新加载一次配置与令牌')
          check(last('greet').sessionId!==previous?.sessionId,'重连复用了错误会话 ID')
          await greeting()
        }
        const before=b.sent.length, pcm=b.sdkFrames
        // Deliver old promises and saved callbacks after a new connection exists.
        b.release?.()
        b.lateFrame?.()
        if(oldMic) feed(oldMic,[...fern,...quiet(50)])
        if(phase==='dictation'){
          const old=b.dictation
          old.onstart?.()
          old.onresult?.({resultIndex:0,results:[{isFinal:true,0:{transcript:'[OLD-DICTATION]'}}]})
          old.onerror?.({error:'not-allowed'})
          old.onend?.()
          await settle()
          check(old===b.dictation && !last('user_text') && !!q('.seg-group button:first-child.active'),
            '迟到听写结果重启旧引擎、提交文字或切换模式')
        }
        if(oldMessage){
          oldMessage({data:JSON.stringify({...previous,type:'audio',pcmBase64})})
          oldMessage({data:JSON.stringify({...previous,type:'transcript',role:'assistant',text:'[OLD-SOCKET]'})})
          oldState?.('disconnected')
          oldSdkError?.({code:'sessionTokenInvalid',message:'PRIVATE_FIXTURE_DETAIL'})
        }
        await settle()
        check(active() && !error() && !q('.chat-messages')?.textContent.includes('[OLD-SOCKET]'),
          '迟到回调污染重连会话')
        check(b.sent.length===before && b.sdkFrames===pcm,'旧录音器或连接迟到发送')
      }
      // A green status badge alone is insufficient. Make one new recording and
      // require a complete audio + end + playback acknowledgement after recovery.
      const user=await utter()
      const acks=packets('playback_end').length, frames=b.sdkFrames, ends=b.endFrames
      if(oldMessage){
        // A stale socket must not reach a live matching session and turn either.
        const ids={sessionId:user.sessionId,turnId:user.turnId}
        oldMessage({data:JSON.stringify({...ids,type:'audio',pcmBase64})})
        oldMessage({data:JSON.stringify({...ids,type:'transcript',role:'assistant',text:'[OLD-SOCKET]'})})
        await settle()
        check(b.sdkFrames===frames && !q('.chat-messages')?.textContent.includes('[OLD-SOCKET]'),
          '旧连接借当前轮次提交了音频或字幕')
      }
      b.emit(user,{type:'audio',pcmBase64})
      b.emit(user,{type:'turn_end'})
      b.controller.onConversationState('idle')
      await settle()
      check(b.sdkFrames===frames+1 && b.endFrames===ends+1 && packets('playback_end').length===acks+1 &&
        last('playback_end')?.turnId===user.turnId && !!q('.live-state-badge.idle'),'恢复后未完成新语音播放')
      check(b.maxTracks===1 && b.maxContexts===1 && b.maxSockets===1 && b.maxViews===1,
        '重复麦克风、音频上下文、业务连接或数字人视图')
      await click('.active-mic-controls .mic-trigger-btn')
      check(b.tracks===0 && b.contexts===0,'静音后仍有录音器占用')
    } catch(err) {
      check(false,err.message)
    } finally {
      const b=frame.contentWindow?.__isolated
      check(!!b && !b.leaked,'敏感错误或令牌显示在页面或日志')
      check(!!b && !b.errors.length,'发生未处理异常')
      frame.remove()
      finishStep()
    }
  }
}
