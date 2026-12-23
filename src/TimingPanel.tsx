import { LocalAnalytics } from './LocalAnalytics'
import type { JourneySnapshot } from './utils/journey'
import { Icon } from './Studio'
import { useRef } from 'react'
import type { TurnMetrics } from './types'
import { ms, summarize } from './utils/timing'

const kinds = { voice: '录音', text: '文字', greeting: '开场', replay: '重播', dictation: '听写' }
const outcomes = { pending: '进行中', completed: '已播完', failed: '失败', interrupted: '已中断', ignored: '无有效语音' }

function ModelDetails({ row }: { row: TurnMetrics }) {
  if (row.cached) return <>缓存命中<small>{row.ttsEngine}</small></>
  if (!row.preferredModels) return <>{row.llmModel || '—'}</>
  return <details>
    <summary>{row.succeededModels?.llm || '查看明细'}</summary>
    {(['asr', 'llm', 'tts'] as const).map(stage => (
      <div key={stage}>
        <strong>{({ asr: '识别', llm: '回复', tts: '合成' })[stage]}</strong>
        <small>首选　{row.preferredModels?.[stage] || '—'}</small>
        <small>尝试　{row.attemptedModels?.[stage]?.join(' → ') || '—'}</small>
        <small>成功　{row.succeededModels?.[stage] || '—'}</small>
      </div>
    ))}
    {row.ttsEngine && <small>音频来源　{row.ttsEngine}</small>}
  </details>
}

export function TimingPanel({ rows, latest, fps, connected, offline, analytics }: { analytics: JourneySnapshot; rows: TurnMetrics[]; latest?: TurnMetrics; fps:number|null; connected:boolean; offline:boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const summary = summarize(rows)
  function download() {
    const blob = new Blob([JSON.stringify({ units: 'ms', serverMarks: 'offsets from server receipt',
      clientClock: 'performance.now', summary, analytics, rows }, null, 2)], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'SpeakFlow-timings.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const measurements = [
    ['语音识别耗时', ms(latest?.asrMs)], ['回复首句耗时', ms(latest?.llmFirstSentenceMs)],
    ['语音合成首包', ms(latest?.ttsFirstChunkMs)], ['服务端准备耗时', ms(latest?.totalServerMs)],
    ['录音提交到数字人播放', ms(latest?.submitToPlayMs)], ['发言结束到 SDK 播放', ms(latest?.voiceToPlayMs)],
  ]
  return <section className="timing-panel" aria-label="技术详情">
    <button className="tech-toggle" onClick={()=>dialog.current?.showModal()}><Icon name="tech" size={17}/>技术详情</button>
    <dialog className="timing-dialog" ref={dialog} aria-label="技术详情">
      <div className="timing-info">
        <h3>技术详情</h3>
        <button className="ghost-btn" disabled={!rows.length && !analytics.sessions} onClick={download}>导出脱敏数据</button>
        <button className="ghost-btn" onClick={() => dialog.current?.close()}>关闭</button>
      </div>
      <p>{offline ? '离线预览无真实测量。' : ''}Motion Server　{connected ? '已连接' : '未连接'}　{fps ?? '—'} FPS　单声道 PCM16 · 24 kHz</p>
      <p>ASR 语音识别 · LLM 对话生成 · TTS 语音合成　{latest && <strong>{latest.cached ? '缓存开场' : latest.quick ? '快捷句' : kinds[latest.kind]} · {outcomes[latest.outcome]}</strong>}</p>
    <div className="metrics-strip">
      {measurements.map(([label, value], i) =>
        <div className={i >= 4 ? 'metric-box highlight' : 'metric-box'} key={label}>
          <span className="m-label">{label}</span><strong className="m-val">{value}</strong>
        </div>)}
    </div>
      <p>正常录音 {summary.count} 轮　最快 {ms(summary.fastest)}　中位数 {ms(summary.median)}　最慢 {ms(summary.slowest)}　录音失败 {summary.failures} 轮</p>
      <div className="timing-table"><table>
        <thead><tr>{['轮次', '输入', '识别', '回复首句', '合成首包', '提交到播放', '发言到播放', '回复模型及明细', '降级', '达上限', '结果'].map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) =>
          <tr key={row.turnId} title={row.turnId}>
            <td>{i + 1}</td><td>{row.cached ? '缓存开场' : row.quick ? '快捷句' : kinds[row.kind]}</td>
            <td>{ms(row.asrMs)}</td><td>{ms(row.llmFirstSentenceMs)}</td><td>{ms(row.ttsFirstChunkMs)}</td>
            <td>{ms(row.submitToPlayMs)}</td><td>{ms(row.voiceToPlayMs)}</td>
            <td><ModelDetails row={row} /></td>
            <td>{row.fallback == null ? '—' : row.fallback ? '是' : '否'}</td>
            <td>{row.kind === 'voice' ? row.capped ? '是' : '否' : '—'}</td>
            <td>{outcomes[row.outcome]}<small>{row.reason || ''}</small></td>
          </tr>)}</tbody>
      </table></div>
      <p>展开模型明细可查看首选、实际尝试和成功返回的模型。“—”表示尚无对应记录。模型返回成功后，播放仍可能中断。</p>
      <p>统计本页最近 100 轮。仅用正常播完且未达到录音上限的录音计算提交到播放耗时。播放时间取 SDK 首次进入 playing 的回调，扬声器实际出声未测量。</p>
      <p>录音上限表示程序自动收尾。转写是否遗漏词句需对照原话。导出文件不含录音和对话正文。</p>
      <LocalAnalytics data={analytics} offline={offline}/>
    </dialog>
  </section>
}
