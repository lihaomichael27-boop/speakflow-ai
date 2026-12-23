// Isolated P2 UI regression. Use the real recorder and app state machine. The
// test only injects fixture audio, socket replies and rehearsal ASR responses.
import {arrayBufferToBase64} from '../../src/utils/audioPipeline.ts'
import {createPracticeTest} from './practice.js'
import {settle,wait} from './reliability.js'

const originalText='I was responsible of onboarding.'
const correctedText='I was responsible for onboarding.'
const unrelated='Thank you.'
const coach='Could you tell me more about the results?'
const review='dialog.review-dialog[open]'
const button='.view-review-btn'
const mic='.active-mic-controls .mic-trigger-btn'
const result='.rehearse-result'
const beginDrill='.rehearse-btn'
const cancelDrill='.rehearse-cancel'

export async function learning(deps) {
  const test=createPracticeTest(deps,'P2')
  const {check,feed,quiet,original,corrected,thankYou,fern,hasFullRecording}=deps

  async function answer(ctx, text=originalText, source=original){
    const packet=await ctx.record(source)
    ctx.caption(packet,'user',text)
    await ctx.reply(packet,coach)
    return packet
  }

  // Read only the rendered local event counters, separately from dialogue and
  // the per-turn table. Require both absence of content and the expected events.
  async function analytics(ctx,expected,exportCounts){
    const {q,click,win,b}=ctx
    await click('.tech-toggle')
    const panel=q('dialog.timing-dialog[open] .local-analytics')
    if(!panel) throw Error('技术详情中未找到本地事件统计')
    const details=panel.querySelector('details')
    if(details && !details.open) details.querySelector('summary').click()
    for(const [name,n] of Object.entries(expected)){
      const value=panel.querySelector('[data-event="'+name+'"]')?.textContent.trim()
      check(value===String(n),name+' 事件应记录 '+n+'，实际 '+value)
    }
    const metrics=Array.from(panel.querySelectorAll('.journey-metrics > div'))
    const metric=label=>metrics.find(item=>item.querySelector('span').textContent===label)?.querySelector('strong')?.textContent
    if(expected.start===1 && expected.three_rounds!=null)
      check(metric('三轮完成率')===(expected.three_rounds===1?'100%':'0%'),'三轮完成率与真实练习数不符')
    if(expected.first_voice===0) check(metric('首轮回复成功率')==='—','没有首次有效开口，仍显示了首轮成功率')
    const sensitive=/onboarding|responsible|Thank you|Could you tell|text fixture|wavBase64|pcmBase64|audio\/wav|RIFF|UklGR|PRIVATE_FIXTURE|isolated-token-/i
    check(!sensitive.test(panel.outerHTML),
      '运营统计中包含对话正文、录音或服务数据')
    const timing=q('dialog.timing-dialog[open] .timing-table tbody')
    const rows=Array.from(timing?.querySelectorAll('tr') || [],tr=>[tr.title,tr.textContent])
    if(exportCounts){
      // Intercept the file in this frame. Never open a download or navigate.
      const create=win.URL.createObjectURL, activate=win.HTMLAnchorElement.prototype.click
      let captured
      try {
        win.URL.createObjectURL=blob=>{captured=blob; return create.call(win.URL,blob)}
        win.HTMLAnchorElement.prototype.click=()=>{}
        q('dialog.timing-dialog[open] .timing-info button').click()
      } finally {
        win.HTMLAnchorElement.prototype.click=activate
        win.URL.createObjectURL=create
      }
      if(b.hasDeadline(1000)) b.fireDeadline(1000)
      const serialized=await captured.text()
      const data=JSON.parse(serialized)
      check(!sensitive.test(serialized) && !/"(?:transcript|wav|audio|text|caption)"\s*:/i.test(JSON.stringify(data.rows)),
        '导出泄露了对话、录音或服务信息')
      check(data.rows.length===rows.length,'导出的轮数和页面明细不符')
      for(const [name,n] of Object.entries(exportCounts)){
        check(data.analytics[name]===n,'导出统计 '+name+' 应为 '+n+'，实际 '+data.analytics[name])
      }
      for(const [name,n] of Object.entries(expected)){
        check(data.analytics.events[name]===n,'导出事件 '+name+' 与预期不符')
      }
    }
    const close=Array.from(q('dialog.timing-dialog[open]').querySelectorAll('button')).find(el=>el.textContent==='关闭')
    close.click()
    await settle()
    return rows
  }

  function checkSuggestion(container){
    const suggestions=Array.from(container?.querySelectorAll('.suggestion') || [])
    const actual=suggestions.find(item=>item.querySelector('.original')?.textContent.includes(originalText))
    check(!!actual && suggestions.length<=3,'总结未引用本次录音原句，或超过三条建议')
    check(!!actual?.querySelector('.recommended')?.textContent.includes(correctedText),
      '未给出 responsible for 的完整改进句')
    check(actual?.querySelector('.explanation')?.textContent.includes('for') &&
      !!container.querySelector('.next-goal p')?.textContent.trim(),'表达修改缺少原因或下一次目标')
    check(!/发音评分|英语等级|进步\s*\d+%|\bCEFR\b/i.test(container?.textContent),'出现无依据的等级或进步断言')
  }

  await test('三场景目标与首页回答思路',async ({q,b,click})=>{
    const goals=[
      ['用 3 轮英语讲清一次项目经历。','你负责了什么'],
      ['完成一次自然的英语社交寒暄。','周末'],
      ['介绍你的产品优势，并回应客户追问。','客户'],
    ]
    for(const [i,[goal,prompt]] of goals.entries()){
      if(i) await click('.scenario-item:nth-child('+(i+1)+')')
      await click('.welcome .ib')
      const guide=q('.intro-sheet[open]')
      check(q('.welcome p')?.textContent.includes(goal) && guide?.querySelectorAll('.goal-steps li').length===3 &&
        guide.querySelector('.goal-steps').innerText.includes(prompt),'未展示场景目标及三个回答思路 '+goal)
      await click('.intro-sheet[open] .sheetHead button')
    }
    check(!b.tokenReads && !b.tracks && !b.sent.length,'浏览练习目标触发了服务请求或授权')
  })

  await test('三轮后查看、继续、静音与结束复盘',async ctx=>{
    const {q,b,win,click,packets,begin,record,caption,pcm,terminal,idle,counts,released}=ctx
    const locked=()=>!q(button) || q(button).disabled
    await begin()
    // Only this child frame advances. The parent runner keeps real deadlines.
    const now=win.performance.now.bind(win.performance)
    let elapsed=65000
    Object.defineProperty(win.performance,'now',{configurable:true,value:()=>now()+elapsed})
    check(locked() && !q(review),'开场后提前开放总结')
    await answer(ctx)
    await answer(ctx,'I interviewed eight users.',fern)
    counts({voice:2})
    check(locked() && !q(review),'只有两轮有效语音就能查看总结')
    const third=await record()
    caption(third,'user','We improved the welcome screen.')
    caption(third,'assistant',coach)
    pcm(third)
    terminal(third)
    await settle()
    check(locked() && !q(review),'第三次回复尚未播完就开放总结')
    idle()
    await settle()
    counts({voice:3})
    const previous=b.processor.onaudioprocess
    await click(button)
    check(!!q(review+' .learning-review') && !b.tracks && !b.contexts,'打开总结时未暂停原录音器')
    checkSuggestion(q(review))
    check(q(review+' .review-keep p')?.textContent==='We improved the welcome screen.',
      '值得保留的表达未引用真实回答')
    check(q(review+' .review-facts')?.textContent.includes(b.config.scenarios[0].title) &&
      q(review+' .review-facts b')?.textContent==='3' &&
      /^1 分 \d{2} 秒$/.test(q(review+' .review-duration')?.textContent),'总结的场景、时长或有效轮次不正确')
    check(!q(review+' .rehearse-btn:not(:disabled)'),'实时会话中开放了另一条复练录音通道')
    const sent=b.sent.length
    feed(previous,[...fern,...quiet(50)])
    await settle()
    check(b.sent.length===sent && b.tracks===0 && b.activeSockets===1 && b.activeViews===1,
      '查看中仍在提交录音，或过早断开实时会话')
    elapsed+=120000
    await click(review+' .continue-btn')
    await wait(()=>!q(review) && b.tracks===1 && b.processor.onaudioprocess!==previous,'关闭总结后恢复监听')
    await answer(ctx,'We shipped the change last month.',fern)
    counts({voice:4})
    check(packets('greet').length===1 && b.tokenReads===1 && b.sockets===1,'继续练习时重复连接或开场')
    await click(mic)
    const grants=b.grants
    await click(button)
    await click(review+' .continue-btn')
    check(!b.tracks && b.grants===grants && !q('.mic-trigger-btn.live'),'查看总结后意外取消了用户静音')
    await click(button)
    await click(review+' .finish-review-btn')
    await wait(()=>!!q('.restart-session-btn'),'从总结直接结束')
    released()
    check(!q(review) && !!q('.learning-review'),'结束后遗留弹窗或丢失总结')
    check(q('.review-duration')?.textContent.startsWith('1 分 '),'查看总结的两分钟被计入了语音练习时长')
    counts({voice:4})
    await analytics(ctx,{start:1,connected:1,first_voice:1,first_reply:1,three_rounds:1,end:1,summary:4,rehearsal:0})
  })

  await test('仅开场、快捷句和无效录音不产生虚构的语音建议',async ctx=>{
    const {q,b,click,begin,last,record,caption,reply,counts,finish}=ctx
    // Put the target mistake in the coach's own words. It must not be
    // attributed to the learner, even if it appears in the conversation.
    await begin(originalText)
    await click('.hints-toggle')
    await click('.qp-chip')
    const quick=last('user_text')
    caption(quick,'user',quick.text)
    await reply(quick,correctedText)
    b.emit(await record(),{type:'noise_ignored'})
    await settle()
    await finish()
    counts({voice:0,quick:1,invalid:1})
    const summary=q('.learning-review')
    check(!!summary && !summary.textContent.includes(originalText) && !summary.textContent.includes(quick.text),
      '空总结把老师或快捷句当成了用户语音')
    check(!summary?.querySelector('.suggestion .original') && !q(beginDrill),'无有效语音时捏造了原句或开放了复练')
    check(!b.rehearsals.length && !b.tracks && b.tokenReads===1,'空总结触发了录音或新会话')
    await analytics(ctx,{start:1,connected:1,first_voice:0,first_reply:0,three_rounds:0,end:1,summary:1,rehearsal:0})
  })

  async function earlyReview(ctx){
    const {win,b,root,q,begin,counts,finish,click}=ctx
    await begin()
    await answer(ctx)
    const old=b.processor.onaudioprocess
    let released
    const observer=new win.MutationObserver(()=>{
      if(q('.restart-session-btn') && q('.learning-review') && released===undefined)
        released=!b.activeViews && !b.activeSockets && !b.tracks && !b.contexts
    })
    observer.observe(root,{childList:true,subtree:true})
    try { await finish() } finally { observer.disconnect() }
    check(released,'提前结束未先释放数字人和麦克风')
    counts({voice:1,attemptedVoice:1})
    checkSuggestion(q('.learning-review'))
    await click('.showlog')
    check(q('#logpane:not([inert]) .chat-messages')?.innerText.includes(originalText),'提前结束丢失了真实对话')
    await click('#logpane .closeLog')
    check(!!q(beginDrill) && !q(beginDrill).disabled,'有效建议旁没有可用的复练入口')
    feed(old,[...fern,...quiet(50)])
    await settle()
    check(!b.rehearsals.length && !b.tracks,'旧回调在结束后继续提交')
  }

  async function capture({q,b,click},source){
    const previous=b.processor, grants=b.grants
    await click(beginDrill)
    await wait(()=>q('.rehearse-send') && b.tracks===1 && b.processor!==previous,'独立复练录音器')
    check(b.grants===grants+1 && b.contexts===1 && !b.activeSockets && !b.activeViews,
      '复练没有使用独立的单路录音器')
    const callback=b.processor.onaudioprocess
    feed(callback,[...quiet(4),...source,...quiet(3)])
    await settle()
    return callback
  }

  async function submitDrill(ctx,text,source,fault=''){
    const {win,b,click}=ctx
    b.fault=fault
    b.rehearsalText=text
    const n=b.rehearsals.length
    const old=await capture(ctx,source)
    await click('.rehearse-send')
    await wait(()=>b.rehearsals.length>n,'复练录音 POST')
    const request=b.rehearsals.at(-1)
    check(request.method==='POST' && request.contentType==='audio/wav' && request.body instanceof win.ArrayBuffer &&
      hasFullRecording({wavBase64:arrayBufferToBase64(request.body)},source),
      '复练未提交真实完整的 12 kHz 单声道 WAV')
    check(!request.tracks && !request.contexts,'发起复练识别前未关闭采集')
    feed(old,[...fern,...quiet(50)])
    await settle()
    check(b.rehearsals.length===n+1 && !b.tracks && !b.contexts,'提交复练后没有释放麦克风或迟到回调重复提交')
    return request
  }

  await test('日常总结 · 按含义任选一句复练，保留正式轮数',async ctx=>{
    const {q,b,click,begin,counts,finish}=ctx
    await click('.scenario-item:nth-child(2)')
    await begin()
    const originalLine='I am boring now. So.'
    await answer(ctx,originalLine)
    await finish()
    const card=q('.learning-review .suggestion')
    check(card?.querySelector('.original')?.textContent===originalLine,'未保留用户原话')
    check(card?.querySelector('.recommended')?.textContent==="I'm bored now. / I'm boring now.",'两种含义未分别给出完整句')
    const explanation=card?.querySelector('.explanation')?.textContent || ''
    check(explanation.includes('选一句') && explanation.includes('末尾的 So') && !explanation.includes('原句也正确'),
      '总结未区分两种含义或未提示残句')
    const sent=b.sent.length
    for(const [line,expected] of [["I'm bored now.",'adopted'],['I am boring now.','adopted'],
      ["I'm bored now. I'm boring now.",'uncertain']]){
      await submitDrill(ctx,line,corrected)
      await wait(()=>q(result)?.querySelector('p')?.textContent===line,'本次复练反馈')
      check(q(result)?.dataset.result===expected,'复练没有逐句判断两种含义')
    }
    counts({voice:1,attemptedVoice:1})
    check(b.sent.length===sent && b.tokenReads===1 && !b.tracks && !b.activeSockets,'复练开启了额外的数字人对话或未释放采集')
  })

  await test('提前结束与复练 · 旧错误、无关回答、服务异常和正确搭配',async ctx=>{
    const {b,q,counts}=ctx
    await earlyReview(ctx)
    const sent=b.sent.length
    const before=await analytics(ctx,{start:1,first_voice:1,first_reply:1,end:1,summary:1,rehearsal:0})
    check(before.length===2,'原逐轮数据不含开场与一次语音')
    for(const [expected,text,source] of [
      ['retry',originalText,original],['uncertain',unrelated,thankYou],
      ['error','',original],['adopted',correctedText,corrected],
    ]){
      await submitDrill(ctx,text,source,expected==='error'?'rehearsalError':'')
      await wait(()=>q(result),'复练反馈 '+expected)
      const actual=q(result)
      check(actual.dataset.result===expected,'复练应为 '+expected+'，实际为 '+actual.dataset.result)
      if(text) check(actual.querySelector('p')?.textContent===text,'复练未显示本次真实转写')
      check(!!actual.textContent.trim() && !actual.textContent.includes('PRIVATE_FIXTURE_DETAIL'),'复练反馈为空或显示了内部错误')
    }
    counts({voice:1,attemptedVoice:1,failed:0})
    const after=await analytics(ctx,{start:1,connected:1,end:1,three_rounds:0,summary:1,rehearsal:4},
      {submitted:1,voices:1,rehearsed:1,eligible:1})
    check(JSON.stringify(before)===JSON.stringify(after),'复练污染语音逐轮记录或耗时')
    check(b.tokenReads===1 && b.starts===1 && b.sockets===1 && b.sent.length===sent &&
      !b.activeViews && !b.activeSockets && !b.pendingDeadlines().length,'复练申请了新会话或遗留后台任务')
  })

  await test('复练取消 · 等待授权、录音中、识别中和重新开始',async ctx=>{
    const {b,q,click,begin,counts,finish}=ctx
    await earlyReview(ctx)
    b.fault='micHang'
    await click(beginDrill)
    await wait(()=>b.blocked==='mic','待决授权')
    await click(cancelDrill)
    b.release()
    b.fault=''
    await settle()
    check(!b.tracks && !b.contexts && !b.rehearsals.length,'取消后迟到的授权仍打开录音器')
    const old=await capture(ctx,corrected)
    await click(cancelDrill)
    feed(old,[...fern,...quiet(50)])
    await settle()
    check(!b.tracks && !b.contexts && !b.rehearsals.length && !q('.rehearse-send'),'取消录音后仍监听或提交')
    await analytics(ctx,{rehearsal:0})
    const pending=await submitDrill(ctx,originalText,original,'rehearsalHang')
    await click(cancelDrill)
    check(pending.signal?.aborted && !q('.rehearse-send') && !b.tracks,'取消识别未终止 POST 请求')
    await submitDrill(ctx,correctedText,corrected)
    await wait(()=>q(result)?.dataset.result==='adopted','取消后再次复练')
    b.release()
    await settle()
    check(q(result)?.dataset.result==='adopted' && b.rehearsals.length===2,'已取消的旧识别覆盖了本次复练结果')
    check(b.tokenReads===1 && b.sockets===1 && !b.pendingDeadlines().length,'取消复练后残留任务或申请了新的数字人连接')
    await analytics(ctx,{rehearsal:2,restart:0})
    const beforeRestart=await capture(ctx,original)
    await begin('[SECOND PRACTICE]')
    feed(beforeRestart,[...fern,...quiet(50)])
    await settle()
    counts({voice:0})
    check(!q(result) && !q('.chat-messages').textContent.includes(originalText) &&
      b.rehearsals.length===2 && b.tracks===1,'重开后残留上次转写、复练录音或反馈')
    await finish()
    check(!q(beginDrill) && !q('.learning-review')?.textContent.includes(originalText),'新总结复用了上次原句')
    await analytics(ctx,{start:2,connected:2,end:2,summary:2,rehearsal:2,restart:1})
  })

  await test('复练授权拒绝、过短录音与识别超时',async ctx=>{
    const {b,q,click,released}=ctx
    await earlyReview(ctx)
    b.fault='denied'
    await click(beginDrill)
    await wait(()=>q(result)?.dataset.result==='error','复练权限提示')
    check(!b.tracks && !b.contexts && !b.rehearsals.length,'复练拒绝授权仍采集或发送')
    b.fault=''
    await click(beginDrill)
    await wait(()=>b.tracks && q('.rehearse-send'),'拒绝后重新录音')
    feed(b.processor.onaudioprocess,quiet(1))
    await click('.rehearse-send')
    check(q(result)?.dataset.result==='error' && !b.rehearsals.length && !b.tracks,'过短录音仍提交识别')
    await capture(ctx,original)
    b.fireDeadline(15000)
    await settle()
    check(!b.tracks && !b.contexts && !b.rehearsals.length && !!q('.rehearse-send'),
      '十五秒上限后没有停采等待用户提交')
    await click(cancelDrill)
    const request=await submitDrill(ctx,correctedText,corrected,'rehearsalHang')
    b.fireDeadline(11000)
    await wait(()=>request.signal?.aborted && q(result)?.dataset.result==='error','复练超时后清理请求')
    b.release()
    await settle()
    check(q(result)?.dataset.result==='error' && !q(beginDrill)?.disabled,'超时响应覆盖了错误或无法继续复练')
    released()
    await analytics(ctx,{rehearsal:1,start:1,end:1})
  })

  await test('听写原句可复盘，网络切换只计一次且不冒充语音完成',async ctx=>{
    const {b,q,begin,click,last,caption,reply,finish,counts,released}=ctx
    await begin()
    await click('.seg-group button:nth-child(3)')
    const dictation=b.dictation
    dictation.onresult?.({resultIndex:0,results:[{isFinal:true,0:{transcript:originalText}}]})
    await settle()
    const text=last('user_text')
    caption(text,'user',text.text)
    await reply(text,coach)
    const fail=dictation.onerror
    fail({error:'network'})
    await wait(()=>b.tracks===1 && dictation.aborted,'听写断网后切回自由开口')
    fail({error:'network'})
    await settle()
    await finish()
    released()
    counts({voice:0,dictation:1})
    checkSuggestion(q('.learning-review'))
    check(q('.suggestion .quote-label')?.textContent.includes('浏览器听写'),'听写原句标注来源错误')
    await analytics(ctx,{network_error:1,first_voice:0,first_reply:0,three_rounds:0,end:1,rehearsal:0},
      {submitted:0,voices:0,rehearsed:0,eligible:1})
  })

  await test('运营指标 · 截断、主动打断和网络异常',async ctx=>{
    const {q,b,click,begin,packets,last,caption,pcm,finish}=ctx
    await click('.scenario-item:nth-child(2)')
    await click('.seg-group button:nth-child(2)')
    await begin()
    await click(mic)
    // Daily speech has a 20s cap. Simulate a real contiguous 48kHz capture.
    const count=Math.ceil(20*48000/fern[0].length)
    feed(b.processor.onaudioprocess,Array.from({length:count},(_,i)=>fern[i%fern.length]))
    await wait(()=>last('user_audio'),'达到录音时长上限')
    const packet=last('user_audio')
    check(packet.capped && packets('user_audio').length===1,'时长上限没有单独标记')
    caption(packet,'user',originalText)
    caption(packet,'assistant',coach)
    pcm(packet)
    await click('.interrupt-btn')
    b.socket.close()
    await wait(()=>q('[data-error="socket"]'),'断线提示')
    await finish()
    await analytics(ctx,{capped:1,interrupt:1,network_error:1,three_rounds:0,end:1})
  })
}
