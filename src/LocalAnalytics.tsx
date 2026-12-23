import type { JourneySnapshot } from './utils/journey'
import { ms } from './utils/timing'

const labels = {
  start:'点击开始', connected:'连接就绪', first_voice:'首次有效开口', first_reply:'首轮成功',
  three_rounds:'完成三轮', interrupt:'主动插话', capped:'录音达上限', network_error:'网络异常',
  end:'主动结束', summary:'查看总结', rehearsal:'提交复练', restart:'再练一次',
  scenario:'中途切场景', reconnect:'重新连接',
}
const percent = (ratio:number|null) => ratio==null || !Number.isFinite(ratio) ? '—' : Number((ratio*100).toFixed(1))+'%'
const displayCount = (value:string|number) =>
  typeof value==='number' && !Number.isFinite(value) ? '—' : value
export function LocalAnalytics({data, offline}:{data:JourneySnapshot;offline:boolean}) {
  const { events, sessions, submitted, rates } = data
  const items = [
    ['三轮完成率',percent(rates.completion),events.three_rounds,sessions],
    ['首次开口率',percent(rates.speaking),events.first_voice,events.connected],
    ['首轮回复成功率',percent(rates.reply),events.first_reply,events.first_voice],
    ['场均有效轮次',rates.rounds==null ? '—' : rates.rounds.toFixed(1),data.voices,sessions],
    ['录音达上限率',percent(rates.capped),events.capped,submitted],
    ['平均响应延迟',ms(rates.latency ?? undefined),data.latencySamples,'个样本'],
    ['表达复练率',percent(rates.rehearsal),data.rehearsed,data.eligible],
  ]
  return <section className="local-analytics">
    <h3>本页练习统计</h3>
    <p>{offline ? '离线演示和试写不参与统计。' : '只计当前页面内的练习，刷新后清空。'}暂无有效数据的指标显示“—”。</p>
    <div className="journey-metrics">{items.map(([label,value,n,d],i)=>
      <div key={label}><span>{label}</span><strong>{value}</strong><small>{displayCount(n)}{i===5?' ':' / '}{displayCount(d)}</small></div>
    )}</div>
    <details>
      <summary>查看计数与计算方法</summary>
      <div className="journey-events">{(Object.keys(labels) as (keyof typeof labels)[]).map(k=>
        <span key={k}>{labels[k]} <b data-event={k}>{displayCount(events[k])}</b></span>)}</div>
      <p>三轮完成率按完成至少三轮的练习数除以发起练习数计算。开始包含再练一次。切换场景或重连会新开练习，换外教保留当前进度。进行中和连接失败也计入发起数。</p>
      <p>首次开口率按有有效录音转写的练习数除以连接就绪数计算。首轮成功要求首次有效开口的回复完整播完。场均轮次按发起练习数计算。达上限率只反映已提交录音中触及程序时长上限的比例，不能判断是否丢字。</p>
      <p>响应延迟取完整语音轮次中最后人声到首次播放回调的均值。复练率按提交过复练录音的练习数除以结束后提供复练入口的练习数计算，同一次练习反复提交只算一次。自动展示结束总结也计一次查看。</p>
    </details>
  </section>
}
